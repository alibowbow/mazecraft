/**
 * Depth-averaged shallow-water flow on a staggered grid (water depth at cell
 * centres, velocities on faces), after Stelling & Duinmeijer (2003). Each
 * basin of a garden has its own grid; walls are solid cells and weirs are
 * one-cell crests, so flow over steps, spreading fronts, jets, eddies and
 * hydraulic jumps all come out of the equations: the full momentum balance
 * (advection, surface slope, bed friction) and continuity. The update is
 * exactly mass-conserving: every face flux is taken from one cell and given
 * to its neighbour in the same step.
 */

export const G = 9.81
export const RHO = 1000
/** Manning roughness of glazed ceramic (s·m^-1/3). */
export const MANNING = 0.011
/** Kinematic viscosity of water (m²/s): it holds back films a few millimetres thin. */
export const VISCOSITY = 1.1e-6
/** Below this depth a cell is dry and passes no water (m). */
export const DRY = 2e-4
/**
 * Free overfall: once the water beyond a brink falls away, the flow over it
 * is critical and carries Q/w = C·H^1.5 for a head H above the brink
 * (C = √g·(2/3)^1.5 ≈ 1.705, the broad-crested weir).
 */
export const OVERFALL = Math.sqrt(G) * Math.pow(2 / 3, 1.5)
/** (Critical velocity)² at a free brink per g·H, for the head H upstream. */
const BRINK_FROUDE2 = Math.pow(2 / 3, 3)
/**
 * Safety net only: friction and advection keep real sheets well below this
 * Froude number (squared here), even in the tip of a dam-break wave.
 */
const MAX_FROUDE2 = 6 * 6
/** Share of a cell the current may cross in one step, and of the wave limit. */
const COURANT_FLOW = 0.48
const COURANT_WAVE = 0.72
/** Cells per side of the tiles that are skipped while they are dry. */
const TILE = 8
/** Steps between surveys of speed and wet tiles: water crosses less than a tile in them. */
const SURVEY = 4

export interface GridSpec {
  x0: number
  y0: number
  dx: number
  nx: number
  ny: number
}

/** Bit pattern of a float32, for the inverse cube root below. */
const float = new Float32Array(1), bits = new Int32Array(float.buffer)

/** d^(-1/3) to about 1e-5, without a division or a library call. */
export function inverseCubeRoot(d: number): number {
  float[0] = d
  bits[0] = 0x54a2fa8c - (bits[0] / 3 | 0)
  let y = float[0]
  y *= 1.3333333333333333 - 0.3333333333333333 * d * y * y * y
  y *= 1.3333333333333333 - 0.3333333333333333 * d * y * y * y
  return y
}

/** Half a van Leer-limited slope from two neighbouring differences (0 at an extremum). */
const halfSlope = (a: number, b: number): number => a * b > 0 ? a * b / (a + b) : 0

/** The faces of one direction: velocity, discharge and the open ones among them. */
interface Faces {
  /** Cell on the far side of each open face; the near one lies `stride` before it. */
  list: Int32Array
  /** Height over which water passes each open face: the higher of its two beds. */
  brink: Float64Array
  /** First open face of each tile (and the end of the last). */
  start: Int32Array
}

export class ShallowWaterGrid {
  readonly x0: number
  readonly y0: number
  readonly dx: number
  readonly nx: number
  readonly ny: number
  readonly count: number
  /** Bed elevation (absolute z) per cell. */
  readonly bed: Float32Array
  /** Walls. The outermost ring of cells is always solid. */
  readonly solid: Uint8Array
  /** Water depth per cell (m). */
  readonly h: Float64Array
  /** Velocity on the x faces: face c sits between cells c - 1 and c. */
  readonly u: Float32Array
  /** Velocity on the y faces: face c sits between cells c - nx and c. */
  readonly v: Float32Array
  /** Discharge per metre through the faces in the last step (m²/s). */
  readonly qx: Float64Array
  readonly qy: Float64Array
  /** Faces shut by a wall too thin to hold a cell of its own (1: shut). */
  readonly shutX: Uint8Array
  readonly shutY: Uint8Array
  /** Pool of each cell: falling water stays in the zone it lands in. */
  readonly zone: Int32Array
  /** Highest water surface at the start of the last step. */
  highest = -Infinity
  /** Fastest flow at the last survey (m/s). */
  speed = 0

  private readonly eta: Float64Array
  /** At cell centres: discharge and the velocity it carries, along x and y. */
  private readonly cqx: Float64Array
  private readonly cux: Float64Array
  private readonly cqy: Float64Array
  private readonly cvy: Float64Array
  /** At cell corners (the lower left of cell c): what crosses from row to row, and from column to column. */
  private readonly kqy: Float64Array
  private readonly kuy: Float64Array
  private readonly kqx: Float64Array
  private readonly kvx: Float64Array

  /** Open cells, faces and corners, tile after tile; built on first use. */
  private ready = false
  private cells = new Int32Array(0)
  private cellStart = new Int32Array(1)
  private corners = new Int32Array(0)
  private cornerStart = new Int32Array(1)
  private x: Faces = { list: this.cells, brink: new Float64Array(0), start: this.cellStart }
  private y: Faces = { list: this.cells, brink: new Float64Array(0), start: this.cellStart }
  private tiles = 0
  private tileOf = new Int32Array(0)
  /** Up to eight neighbours of each tile (-1: none). */
  private tileNeighbours = new Int32Array(0)
  private wet = new Uint8Array(0)
  private active = new Uint8Array(0)
  /** Runs of consecutive active tiles: [from, to) pairs. */
  private runs = new Int32Array(0)
  private runCount = 0
  private untilSurvey = 0
  /** Fastest flow plus waves at the last survey (m/s). */
  private signal = 0
  private limit = Infinity
  private readonly spotCells = new Int32Array(1024)
  private readonly spotWeights = new Float64Array(1024)

  constructor(spec: GridSpec) {
    this.x0 = spec.x0; this.y0 = spec.y0; this.dx = spec.dx; this.nx = spec.nx; this.ny = spec.ny
    this.count = spec.nx * spec.ny
    this.bed = new Float32Array(this.count)
    this.solid = new Uint8Array(this.count).fill(1)
    this.h = new Float64Array(this.count)
    // One spare row, so that the faces beyond an open cell always exist.
    const faces = this.count + spec.nx
    this.u = new Float32Array(faces); this.v = new Float32Array(faces)
    this.qx = new Float64Array(faces); this.qy = new Float64Array(faces)
    this.shutX = new Uint8Array(faces); this.shutY = new Uint8Array(faces)
    this.zone = new Int32Array(this.count)
    this.eta = new Float64Array(this.count)
    this.cqx = new Float64Array(this.count); this.cux = new Float64Array(this.count)
    this.cqy = new Float64Array(this.count); this.cvy = new Float64Array(this.count)
    this.kqy = new Float64Array(faces); this.kuy = new Float64Array(faces)
    this.kqx = new Float64Array(faces); this.kvx = new Float64Array(faces)
  }

  cellAt(x: number, y: number): number {
    const i = Math.floor((x - this.x0) / this.dx), j = Math.floor((y - this.y0) / this.dx)
    return i < 0 || j < 0 || i >= this.nx || j >= this.ny ? -1 : j * this.nx + i
  }

  centre(cell: number): [number, number] {
    return [this.x0 + (cell % this.nx + 0.5) * this.dx, this.y0 + (Math.floor(cell / this.nx) + 0.5) * this.dx]
  }

  volume(): number {
    let sum = 0
    for (let c = 0; c < this.count; c++) sum += this.h[c]
    return sum * this.dx * this.dx
  }

  /** Is there an opening between cell c and the one before it along x / y? */
  openX(c: number): boolean { return !this.solid[c] && !this.solid[c - 1] && !this.shutX[c] }
  openY(c: number): boolean { return !this.solid[c] && !this.solid[c - this.nx] && !this.shutY[c] }

  /**
   * List the open cells, faces and corners, so that a step visits nothing
   * else. Called on the first step; call it again after changing `solid`,
   * `bed` or the shut faces.
   */
  prepare(): void {
    const { nx, ny, count, solid, bed } = this
    for (let i = 0; i < nx; i++) { solid[i] = 1; solid[count - 1 - i] = 1 }
    for (let j = 0; j < ny; j++) { solid[j * nx] = 1; solid[j * nx + nx - 1] = 1 }
    const across = Math.ceil(nx / TILE), down = Math.ceil(ny / TILE)
    const tileAt = new Int32Array(across * down).fill(-1), places: number[] = []
    const tileOf = this.tileOf = new Int32Array(count).fill(-1)
    const cells: number[] = [], cellStart = [0]
    const x = { list: [] as number[], brink: [] as number[], start: [0] }, y = { list: [] as number[], brink: [] as number[], start: [0] }
    for (let tj = 0; tj < down; tj++) for (let ti = 0; ti < across; ti++) {
      const before = cells.length, tile = places.length
      const i1 = Math.min(nx, (ti + 1) * TILE), j1 = Math.min(ny, (tj + 1) * TILE)
      for (let j = tj * TILE; j < j1; j++) for (let i = ti * TILE; i < i1; i++) {
        const c = j * nx + i
        if (solid[c]) continue
        cells.push(c); tileOf[c] = tile
        if (this.openX(c)) { x.list.push(c); x.brink.push(Math.max(bed[c], bed[c - 1])) }
        if (this.openY(c)) { y.list.push(c); y.brink.push(Math.max(bed[c], bed[c - nx])) }
      }
      if (cells.length === before) continue
      tileAt[tj * across + ti] = tile; places.push(tj * across + ti)
      cellStart.push(cells.length); x.start.push(x.list.length); y.start.push(y.list.length)
    }
    // A corner matters where water can cross it beside an open face; it goes
    // with the tile of an open cell around it.
    const cornersOf: number[][] = places.map(() => [])
    for (let j = 1; j < ny; j++) for (let i = 1; i < nx; i++) {
      const c = j * nx + i
      const above = this.openX(c), below = this.openX(c - nx), left = this.openY(c - 1), right = this.openY(c)
      if (!((above || below) && (left || right))) continue
      cornersOf[Math.max(tileOf[c], tileOf[c - 1], tileOf[c - nx], tileOf[c - nx - 1])].push(c)
    }
    const cornerStart = [0]
    for (const list of cornersOf) cornerStart.push(cornerStart[cornerStart.length - 1] + list.length)
    this.cells = Int32Array.from(cells); this.cellStart = Int32Array.from(cellStart)
    this.corners = Int32Array.from(cornersOf.flat()); this.cornerStart = Int32Array.from(cornerStart)
    this.x = { list: Int32Array.from(x.list), brink: Float64Array.from(x.brink), start: Int32Array.from(x.start) }
    this.y = { list: Int32Array.from(y.list), brink: Float64Array.from(y.brink), start: Int32Array.from(y.start) }
    this.tiles = places.length
    this.tileNeighbours = new Int32Array(this.tiles * 8).fill(-1)
    places.forEach((place, tile) => {
      const ti = place % across, tj = (place - ti) / across
      let n = 0
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue
        const oi = ti + di, oj = tj + dj
        this.tileNeighbours[tile * 8 + n++] = oi < 0 || oj < 0 || oi >= across || oj >= down ? -1 : tileAt[oj * across + oi]
      }
    })
    this.wet = new Uint8Array(this.tiles)
    this.active = new Uint8Array(this.tiles)
    this.runs = new Int32Array(this.tiles + 2)
    this.runCount = 0
    this.untilSurvey = 0
    this.ready = true
  }

  /** Look over the water: how fast it moves, and which tiles it can reach before the next survey. */
  private survey(): void {
    const { cellStart, tiles, wet, active, tileNeighbours } = this
    this.speed = 0; this.signal = 0
    for (let t = 0; t < tiles; t++) wet[t] = this.watch(cellStart[t], cellStart[t + 1])
    this.limit = Math.min(COURANT_FLOW * this.dx / Math.max(this.speed, 1e-3), COURANT_WAVE * this.dx / Math.max(this.signal, 1e-3))
    let runs = 0, open = false
    for (let t = 0; t < tiles; t++) {
      let on = wet[t]
      for (let k = t * 8; !on && k < t * 8 + 8; k++) if (tileNeighbours[k] >= 0 && wet[tileNeighbours[k]]) on = 1
      if (!on && active[t]) this.still(t)
      active[t] = on
      if (on && !open) { this.runs[runs * 2] = t; open = true }
      if (!on && open) { this.runs[runs * 2 + 1] = t; runs++; open = false }
    }
    if (open) { this.runs[runs * 2 + 1] = tiles; runs++ }
    this.runCount = runs
    this.untilSurvey = SURVEY
  }

  /** Note the fastest flow and signal among some cells; 1 if any of them holds water. */
  private watch(from: number, to: number): number {
    const { cells, h, u, v, nx } = this
    let any = 0, flow = this.speed, signal = this.signal
    for (let k = from; k < to; k++) {
      const c = cells[k], depth = h[c]
      if (depth <= DRY) continue
      any = 1
      const speed = 0.5 * (Math.abs(u[c]) + Math.abs(u[c + 1]) + Math.abs(v[c]) + Math.abs(v[c + nx]))
      if (speed > flow) flow = speed
      const reach = speed + Math.sqrt(2 * G * depth)
      if (reach > signal) signal = reach
    }
    this.speed = flow; this.signal = signal
    return any
  }

  /** Bring a tile that ran dry to rest. */
  private still(tile: number): void {
    for (const [faces, velocity, discharge] of [[this.x, this.u, this.qx], [this.y, this.v, this.qy]] as const) {
      for (let k = faces.start[tile]; k < faces.start[tile + 1]; k++) { velocity[faces.list[k]] = 0; discharge[faces.list[k]] = 0 }
    }
    for (let k = this.cellStart[tile]; k < this.cellStart[tile + 1]; k++) { const c = this.cells[k]; this.cqx[c] = 0; this.cqy[c] = 0 }
    for (let k = this.cornerStart[tile]; k < this.cornerStart[tile + 1]; k++) { const c = this.corners[k]; this.kqx[c] = 0; this.kqy[c] = 0 }
  }

  /** Longest stable time step for the water as last surveyed (s). */
  stableStep(): number {
    if (!this.ready) this.prepare()
    if (this.untilSurvey <= 0) this.survey()
    return this.limit
  }

  /** Is there any water that can move? */
  get flowing(): boolean {
    if (!this.ready) this.prepare()
    if (this.untilSurvey <= 0) this.survey()
    return this.runCount > 0
  }

  /**
   * One explicit step. First the momentum flux through every cell centre and
   * corner, upwinded with a limited slope; then each face's velocity from
   * that advection, the surface slope (with hydrostatic reconstruction at
   * steps, so a lower dry bed never pulls water through a wall), friction,
   * and critical flow over free brinks; then the discharges, limited so that
   * no cell gives away more water than it holds.
   */
  step(dt: number): void {
    if (!this.ready) this.prepare()
    if (this.untilSurvey <= 0) this.survey()
    this.untilSurvey--
    const { runs, runCount, cellStart, cornerStart, x, y, nx } = this
    this.highest = -Infinity
    for (let r = 0; r < runCount; r++) {
      this.centres(cellStart[runs[r * 2]], cellStart[runs[r * 2 + 1]])
      this.crossings(cornerStart[runs[r * 2]], cornerStart[runs[r * 2 + 1]])
    }
    for (let r = 0; r < runCount; r++) {
      const from = runs[r * 2], to = runs[r * 2 + 1]
      this.momentum(x, x.start[from], x.start[to], 1, nx, this.u, this.qx, this.cqx, this.cux, this.kqy, this.kuy, dt)
      this.momentum(y, y.start[from], y.start[to], nx, 1, this.v, this.qy, this.cqy, this.cvy, this.kqx, this.kvx, dt)
    }
    for (let r = 0; r < runCount; r++) this.ration(cellStart[runs[r * 2]], cellStart[runs[r * 2 + 1]], dt)
    for (let r = 0; r < runCount; r++) this.balance(cellStart[runs[r * 2]], cellStart[runs[r * 2 + 1]], dt)
  }

  /** Surface height, and the discharge and upwind velocity through each cell centre. */
  private centres(from: number, to: number): void {
    const { cells, nx, bed, h, eta, u, v, qx, qy, cqx, cux, cqy, cvy } = this
    let highest = this.highest
    for (let k = from; k < to; k++) {
      const c = cells[k], z = bed[c] + h[c]
      eta[c] = z
      if (z > highest) highest = z
      const flowX = 0.5 * (qx[c] + qx[c + 1])
      cqx[c] = flowX
      if (flowX !== 0) {
        const a = u[c], b = u[c + 1]
        cux[c] = flowX > 0 ? a + halfSlope(a - u[c - 1], b - a) : b - halfSlope(u[c + 2] - b, b - a)
      }
      const flowY = 0.5 * (qy[c] + qy[c + nx])
      cqy[c] = flowY
      if (flowY !== 0) {
        const a = v[c], b = v[c + nx]
        cvy[c] = flowY > 0 ? a + halfSlope(a - v[c - nx], b - a) : b - halfSlope(v[c + 2 * nx] - b, b - a)
      }
    }
    this.highest = highest
  }

  /** What crosses each corner: x momentum carried from row to row, y momentum from column to column. */
  private crossings(from: number, to: number): void {
    const { corners, nx, u, v, qx, qy, kqy, kuy, kqx, kvx } = this
    for (let k = from; k < to; k++) {
      const c = corners[k]
      const up = 0.5 * (qy[c - 1] + qy[c])
      kqy[c] = up
      if (up !== 0) {
        const a = u[c - nx], b = u[c]
        kuy[c] = up > 0 ? a + halfSlope(a - u[c - 2 * nx], b - a) : b - halfSlope(u[c + nx] - b, b - a)
      }
      const right = 0.5 * (qx[c - nx] + qx[c])
      kqx[c] = right
      if (right !== 0) {
        const a = v[c - 1], b = v[c]
        kvx[c] = right > 0 ? a + halfSlope(a - v[c - 2], b - a) : b - halfSlope(v[c + 1] - b, b - a)
      }
    }
  }

  /**
   * New velocity and discharge of the open faces of one direction: `stride`
   * leads across a face, `cross` along it. Advection is the momentum-
   * conserving form of Stelling & Duinmeijer,
   * (Σ q·û − u·Σ q) / (h̄·Δx), limited so that the result always lies between
   * the velocities it was made of.
   */
  private momentum(
    faces: Faces, from: number, to: number, stride: number, cross: number, velocity: Float32Array, discharge: Float64Array,
    through: Float64Array, carried: Float64Array, beside: Float64Array, carriedBeside: Float64Array, dt: number,
  ): void {
    const { list, brink } = faces, { eta, h } = this
    const reach = dt / this.dx, pull = G * reach
    const rough = dt * G * MANNING * MANNING, viscous = 3 * VISCOSITY * dt
    const maxVelocity2 = (0.9 / reach) ** 2
    for (let k = from; k < to; k++) {
      const c = list[k], a = c - stride, crest = brink[k]
      let near = eta[a] - crest, far = eta[c] - crest
      if (near <= DRY && far <= DRY) { velocity[c] = 0; discharge[c] = 0; continue }
      if (near < 0) near = 0
      if (far < 0) far = 0
      let w = velocity[c]
      const qa = through[a], qb = through[c], qc = beside[c], qd = beside[c + cross]
      const passing = Math.abs(qa) + Math.abs(qb) + Math.abs(qc) + Math.abs(qd)
      if (passing > 0) {
        let share = 2 * reach / (h[a] + h[c])
        if (share * passing > 1) share = 1 / passing
        w += share * (qa * (carried[a] - w) - qb * (carried[c] - w) + qc * (carriedBeside[c] - w) - qd * (carriedBeside[c + cross] - w))
      }
      w -= pull * (far - near)
      const forward = w >= 0
      const depth = forward ? near : far
      if (depth <= DRY) { velocity[c] = 0; discharge[c] = 0; continue }
      // Manning's turbulent friction and the viscous drag of a thin film.
      const root = inverseCubeRoot(depth), root2 = root * root
      w /= 1 + root2 * root2 * (rough * Math.abs(w) + viscous * root2)
      const wave2 = G * depth
      let cap2 = MAX_FROUDE2 * wave2
      if ((forward ? far : near) <= DRY) {
        // Water falling away beyond the brink: tranquil flow passes it at the
        // critical speed, a sheet already faster than its waves shoots on.
        const arriving = forward ? carried[a] : carried[c], arriving2 = through[forward ? a : c] !== 0 ? arriving * arriving : 0
        cap2 = arriving2 > wave2 ? arriving2 : BRINK_FROUDE2 * wave2
      }
      if (cap2 > maxVelocity2) cap2 = maxVelocity2
      if (w * w > cap2) w = w > 0 ? Math.sqrt(cap2) : -Math.sqrt(cap2)
      velocity[c] = w
      discharge[c] = w * depth
    }
  }

  /** Scale down what leaves a cell that would run dry within the step. */
  private ration(from: number, to: number, dt: number): void {
    const { cells, nx, h, qx, qy } = this, reach = dt / this.dx
    for (let k = from; k < to; k++) {
      const c = cells[k]
      const a = qx[c], b = qx[c + 1], d = qy[c], e = qy[c + nx]
      const leaving = 0.5 * reach * (Math.abs(a) - a + Math.abs(b) + b + Math.abs(d) - d + Math.abs(e) + e)
      if (leaving <= h[c]) continue
      const share = h[c] / leaving
      if (a < 0) qx[c] = a * share
      if (b > 0) qx[c + 1] = b * share
      if (d < 0) qy[c] = d * share
      if (e > 0) qy[c + nx] = e * share
    }
  }

  private balance(from: number, to: number, dt: number): void {
    const { cells, nx, h, qx, qy } = this, reach = dt / this.dx
    for (let k = from; k < to; k++) {
      const c = cells[k]
      const next = h[c] + reach * (qx[c] - qx[c + 1] + qy[c] - qy[c + nx])
      h[c] = next > 0 ? next : 0
    }
  }

  /**
   * Add water that falls onto the grid along a strip `width` wide centred on
   * (x, y) and lying along (ax, ay), blurred by `radius`: the footprint of a
   * nappe or a round jet. It brings its horizontal momentum with it. Returns
   * the volume that found no cell (it missed the basin).
   */
  deposit(x: number, y: number, volume: number, vx: number, vy: number, radius = 0.14, width = 0, ax = 1, ay = 0): number {
    if (volume <= 0) return 0
    if (!this.ready) this.prepare()
    const { dx, nx, ny, solid, zone, h, u, v, spotCells, spotWeights } = this
    const blur = Math.max(radius, dx), half = width / 2
    const ci = Math.floor((x - this.x0) / dx), cj = Math.floor((y - this.y0) / dx)
    const first = Math.ceil((blur * 1.8 + half) / dx)
    let n = 0, best = -1, heaviest = 0
    for (let search = first; search <= first + 5 && !n; search += 2) {
      const i0 = Math.max(1, ci - search), i1 = Math.min(nx - 2, ci + search)
      const j0 = Math.max(1, cj - search), j1 = Math.min(ny - 2, cj + search)
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const c = j * nx + i
        if (solid[c] || n >= spotCells.length) continue
        const px = this.x0 + (i + 0.5) * dx - x, py = this.y0 + (j + 0.5) * dx - y
        const along = Math.max(0, Math.abs(px * ax + py * ay) - half), across = py * ax - px * ay
        const w = Math.exp(-(along * along + across * across) / (blur * blur)) + 1e-6
        if (w < 0.03 && search === first) continue
        if (w > heaviest) { heaviest = w; best = c }
        spotCells[n] = c; spotWeights[n++] = w
      }
    }
    if (!n) return volume
    // It does not splash over a slim wall into the next pool.
    const landed = ci >= 0 && cj >= 0 && ci < nx && cj < ny && !solid[cj * nx + ci] ? cj * nx + ci : best, pool = zone[landed]
    let total = 0
    for (let k = 0; k < n; k++) if (zone[spotCells[k]] === pool) total += spotWeights[k]
    const depth = volume / (total * dx * dx)
    for (let k = 0; k < n; k++) {
      const c = spotCells[k], added = depth * spotWeights[k]
      if (zone[c] !== pool) continue
      h[c] += added
      // The falling water's momentum mixes into the columns about the four
      // faces, half of which stand in this cell.
      if (this.openX(c)) u[c] += (vx - u[c]) * added / (h[c] + h[c - 1])
      if (this.openX(c + 1)) u[c + 1] += (vx - u[c + 1]) * added / (h[c] + h[c + 1])
      if (this.openY(c)) v[c] += (vy - v[c]) * added / (h[c] + h[c - nx])
      if (this.openY(c + nx)) v[c + nx] += (vy - v[c + nx]) * added / (h[c] + h[c + nx])
      if (!this.active[this.tileOf[c]]) this.untilSurvey = 0
    }
    return 0
  }

  /** Take up to `volume` from the given cells in proportion to their depth. Returns what was taken. */
  withdraw(cells: Int32Array, volume: number): number {
    if (volume <= 0 || !cells.length) return 0
    const { h } = this, area = this.dx * this.dx
    let available = 0
    for (let k = 0; k < cells.length; k++) available += h[cells[k]]
    available *= area
    if (available <= 1e-12) return 0
    const taken = Math.min(volume, available * 0.95)
    const keep = 1 - taken / available
    for (let k = 0; k < cells.length; k++) h[cells[k]] *= keep
    return taken
  }

  /** Mean water surface over the wet cells of a set, or NaN if all dry. */
  surface(cells: Int32Array): number {
    const { h, bed } = this
    let sum = 0, wet = 0
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k]
      if (h[c] > DRY * 5) { sum += bed[c] + h[c]; wet++ }
    }
    return wet ? sum / wet : NaN
  }

  /** Cell-centred velocity along x and y. */
  velocityX(cell: number): number { return (this.u[cell] + this.u[cell + 1]) / 2 }
  velocityY(cell: number): number { return (this.v[cell] + this.v[cell + this.nx]) / 2 }
  velocity(cell: number): [number, number] { return [this.velocityX(cell), this.velocityY(cell)] }

  /**
   * Nudge the face velocities around a set of cells along (dirX, dirY) by
   * momentum `impulse` (kg·m/s), e.g. the drag of wheel paddles.
   */
  push(cells: Int32Array, dirX: number, dirY: number, impulse: number): void {
    const { nx, h, u, v } = this, area = this.dx * this.dx
    let mass = 0
    for (let k = 0; k < cells.length; k++) mass += h[cells[k]] * area * RHO
    if (mass <= 1e-6) return
    const half = impulse / mass * 0.5
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k]
      if (h[c] <= DRY) continue
      if (this.openX(c)) u[c] += dirX * half
      if (this.openX(c + 1)) u[c + 1] += dirX * half
      if (this.openY(c)) v[c] += dirY * half
      if (this.openY(c + nx)) v[c + nx] += dirY * half
    }
  }

  reset(): void {
    this.h.fill(0); this.u.fill(0); this.v.fill(0); this.qx.fill(0); this.qy.fill(0)
    this.cqx.fill(0); this.cqy.fill(0); this.kqx.fill(0); this.kqy.fill(0)
    // Faces read the surface of cells beyond the active tiles too: all dry again.
    this.eta.set(this.bed)
    this.active.fill(0); this.runCount = 0
    this.untilSurvey = 0; this.highest = -Infinity; this.speed = 0
  }
}
