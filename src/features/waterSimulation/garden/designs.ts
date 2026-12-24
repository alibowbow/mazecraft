import type { Polyline, Ring, Vec2 } from './polygon'

/**
 * Authored water gardens. Every basin is an open, gravity-fed maze: channels
 * between rounded ceramic walls, low weirs (sills) that split it into pools
 * at different levels, and spouts that pour into the next, lower basin.
 * Plan coordinates: x right, y away from the viewer, z up (metres).
 */
export type GardenId = 'atelier' | 'cascade' | 'split' | 'serpentine' | 'garden' | 'domino'

export interface SillSpec {
  /** Polyline across a gap, from one wall centreline to another. */
  points: Vec2[]
  /** Crest height above the basin's reference floor. */
  crest: number
  /** A paddle wheel turns over this step. */
  wheel?: boolean
}

/** Machinery a spout pours into: a tipping tube, a paddle wheel, or a rain chain it runs down. */
export type SpoutDevice = 'tipper' | 'wheel' | 'chain'

export interface SpoutSpec {
  /** Point on the rim centreline. */
  at: Vec2
  /** Unit direction out of the basin. */
  direction: Vec2
  /** Clear channel width. */
  width: number
  /** Crest height above the basin's reference floor. */
  crest: number
  /** Cantilever beyond the rim's outer face. */
  length: number
  device?: SpoutDevice
}

export type Vec3 = readonly [number, number, number]

/**
 * A long open channel — aqueduct, slide or spiral — fed over a crest in the
 * rim like a spout. Its bed follows `path` (world x, y, z) from the rim's
 * outer face, which it leaves square to the opening; water travels it at
 * channel speed and pours off its end.
 */
export interface ChuteSpec {
  at: Vec2
  direction: Vec2
  width: number
  /** Crest above the basin's reference floor. */
  crest: number
  path: Vec3[]
  /**
   * A sluice blade shuts the chute. Water rises behind it until it spills
   * over the blade into a bucket, whose weight hauls the blade up.
   */
  gate?: { blade: number; travel: number }
  /** Hinged dominoes standing in the channel: arc length of the first and the last, and the gap between them. */
  tiles?: { from: number; to: number; gap: number }
}

/**
 * A hinged vessel that swings under the weight of the water it catches. A
 * pail tips forwards and swings back; a seesaw has two trays and throws each
 * load to the side that has just filled.
 */
export interface ScoopSpec {
  kind: 'pail' | 'seesaw'
  /** Pivot in plan and its height. */
  at: Vec2
  z: number
  /** The way a pail pours; the line a seesaw rocks along. */
  direction: Vec2
  size: number
  /** Length along the axle (m). */
  width: number
}

/**
 * A noria: a great bucket wheel standing in a sump. Its buckets scoop water
 * at the bottom, carry it over the top and tip it into a trough (`path`)
 * that runs to a higher basin.
 */
export interface LiftSpec {
  /** A noria (bucket wheel) or an inclined Archimedes screw. */
  kind?: 'noria' | 'screw'
  /** Noria: wheel centre. Screw: plan position of its lower end, in the sump. */
  center: Vec2
  /** Noria: the wheel's plane (buckets rise on this side). Screw: uphill along its axis. */
  direction: Vec2
  /** Noria: wheel radius. Screw: flight radius. */
  radius: number
  /** Noria: axle height. Screw: axis height at its lower end. */
  hub: number
  width: number
  /** Screw only: axis length and incline (rad). */
  length?: number
  incline?: number
  path: Vec3[]
}

/**
 * A bell siphon: the basin fills to `trigger`, the siphon primes and drains
 * it in a rush down to `stop`, then breaks and the basin fills again.
 */
export interface SiphonSpec {
  /** Bell position inside the basin. */
  at: Vec2
  /** Levels above the basin's reference floor. */
  trigger: number
  stop: number
  diameter: number
  /** Pipe from the bell over the rim to its mouth (world x, y, z). */
  path: Vec3[]
  /** A bucket wheel hung under its mouth: every flush sets it spinning. */
  wheel?: { radius: number; width: number }
}

export interface VesselSpec {
  name: string
  /** Reference floor (top of the bed), absolute z. */
  floor: number
  wallHeight: number
  wallWidth: number
  rimWidth: number
  /** Closed rim centreline. */
  outline: Ring
  walls: Polyline[]
  /** Solid islands and planters, filled up to wall height. */
  islands: Ring[]
  sills: SillSpec[]
  spouts: SpoutSpec[]
  /** Pools containing a seed are lowered by `offset` (≤ 0). */
  floors: { seed: Vec2; offset: number }[]
  chutes?: ChuteSpec[]
  lifts?: LiftSpec[]
  siphons?: SiphonSpec[]
  /** Terminal drain for the receiving basin. */
  drain?: { crest: number; width: number; at: Vec2 }
  planters: Vec2[]
}

export interface SourceSpec {
  tower: Vec2
  lip: Vec2
  lipZ: number
  width: number
  /** Pier silhouette; the ring garden uses a round central column. */
  round?: boolean
  /** Share of the usual supply this spring gives (default 1). */
  flow?: number
}

/** Planting and garden furniture, placed on the terrain (lotus: on the water). */
export type PlantKind = 'olive' | 'rosemary' | 'fern' | 'stones'
  | 'pine' | 'maple' | 'cypress' | 'grass' | 'flowers' | 'lotus' | 'lantern'

/**
 * The island a garden stands on. Its lawn lies at z = 0 and climbs to the
 * raised basins, so they read as pools set into a hillside. Whatever is left
 * out is grown from the basins themselves (crafted gardens give nothing).
 */
export interface LandscapeSpec {
  /** Closed outline of the island; default: a soft hull around the course. */
  island?: Ring
  /** How steeply the ground falls away from raised basins (rise per metre); false keeps it flat. */
  hill?: number | false
  mounds?: { at: Vec2; radius: number; height: number }[]
  patches?: { kind: 'gravel' | 'moss' | 'paving' | 'flowers'; outline: Ring }[]
  /** Stepping-stone paths. */
  paths?: Vec2[][]
}

export interface GardenDesign {
  /** A preset id, or the key a crafted garden is registered under. */
  id: string
  vessels: VesselSpec[]
  source: SourceSpec
  scoops?: ScoopSpec[]
  plants: { kind: PlantKind; at: Vec2; scale: number; z?: number }[]
  landscape?: LandscapeSpec
}

// ---------------------------------------------------------------------------
// Geometric helpers

const TAU = Math.PI * 2

export function roundedRect(cx: number, cy: number, width: number, height: number, radius: number): Ring {
  const r = Math.min(radius, width / 2, height / 2)
  const points: Vec2[] = []
  const corners: [number, number, number][] = [
    [cx + width / 2 - r, cy - height / 2 + r, -Math.PI / 2],
    [cx + width / 2 - r, cy + height / 2 - r, 0],
    [cx - width / 2 + r, cy + height / 2 - r, Math.PI / 2],
    [cx - width / 2 + r, cy - height / 2 + r, Math.PI],
  ]
  for (const [x, y, start] of corners) {
    for (let i = 0; i <= 10; i++) {
      const a = start + i / 10 * Math.PI / 2
      points.push([x + Math.cos(a) * r, y + Math.sin(a) * r])
    }
  }
  return points
}

export function circle(cx: number, cy: number, radius: number, count = Math.max(24, Math.ceil(radius * 40))): Ring {
  return Array.from({ length: count }, (_, i) => {
    const a = i / count * TAU
    return [cx + Math.cos(a) * radius, cy + Math.sin(a) * radius] as Vec2
  })
}

export function arc(cx: number, cy: number, radius: number, from: number, to: number, step = 0.05): Vec2[] {
  const count = Math.max(2, Math.ceil(Math.abs(to - from) * radius / step))
  return Array.from({ length: count + 1 }, (_, i) => {
    const a = from + (to - from) * i / count
    return [cx + Math.cos(a) * radius, cy + Math.sin(a) * radius] as Vec2
  })
}

/** A bend that leaves `from` along `heading` and ends pointing straight at `to`. */
export function elbow(from: Vec2, heading: Vec2, to: Vec2, radius: number): Vec2[] {
  const side = Math.sign(heading[0] * (to[1] - from[1]) - heading[1] * (to[0] - from[0]))
  const cx = from[0] - heading[1] * side * radius, cy = from[1] + heading[0] * side * radius, dx = to[0] - cx, dy = to[1] - cy
  const start = Math.atan2(from[1] - cy, from[0] - cx), end = Math.atan2(dy, dx) - side * Math.acos(radius / Math.hypot(dx, dy))
  return arc(cx, cy, radius, start, start + side * (((end - start) * side % TAU + TAU) % TAU))
}

/**
 * The first bend of a spiral around `centre`: square out of a mouth at angle
 * `a0`, and onto the circle of `radius` at angle `join`, where the two touch.
 */
export function windOut([x, y]: Vec2, mouth: number, radius: number, a0: number, winding: number): { bend: Vec2[]; join: number } {
  const r = (radius ** 2 - mouth ** 2) / (2 * radius), join = a0 + winding * Math.atan2(r, mouth), side = a0 + winding * TAU / 4
  return { bend: arc(x + Math.cos(a0) * mouth + Math.cos(side) * r, y + Math.sin(a0) * mouth + Math.sin(side) * r, r, a0 - winding * TAU / 4, join), join }
}

/** Replace each corner of an open polyline with a circular fillet. */
export function filleted(points: readonly Vec2[], radius: number): Vec2[] {
  if (points.length < 3 || radius <= 0) return points.slice()
  const result: Vec2[] = [points[0]]
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1], [x, y] = points[i], [nx, ny] = points[i + 1]
    const inLength = Math.hypot(x - px, y - py), outLength = Math.hypot(nx - x, ny - y)
    const ux = (x - px) / inLength, uy = (y - py) / inLength, vx = (nx - x) / outLength, vy = (ny - y) / outLength
    const turn = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)
    if (Math.abs(turn) < 1e-3) { result.push(points[i]); continue }
    const cut = Math.min(radius * Math.tan(Math.abs(turn) / 2), inLength * 0.5, outLength * 0.5)
    const r = cut / Math.tan(Math.abs(turn) / 2)
    const sx = x - ux * cut, sy = y - uy * cut
    const side = Math.sign(turn)
    const cx = sx - uy * r * side, cy = sy + ux * r * side
    const a0 = Math.atan2(sy - cy, sx - cx)
    const steps = Math.max(3, Math.ceil(Math.abs(turn) * r / 0.04))
    for (let k = 0; k <= steps; k++) {
      const a = a0 + turn * k / steps
      result.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r])
    }
  }
  result.push(points[points.length - 1])
  return result
}

function hashSeed(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) }
  return h >>> 0
}

/** Mulberry32: small, deterministic, independent of the maze core's RNG. */
export function seededRandom(seed: string): () => number {
  let state = hashSeed(seed)
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------
// Lattice labyrinths

export type Side = 'north' | 'south' | 'east' | 'west'
export interface Cell { i: number; j: number }

export interface LatticeOptions {
  cols: number
  rows: number
  pitch: number
  /** World position of lattice vertex (0, 0): the south-west corner. */
  origin: Vec2
  seed: string
  /** Merged open rooms (internal walls removed). */
  rooms?: { i: number; j: number; w: number; h: number }[]
  /** Cells that become solid islands. */
  solids?: Cell[]
  entry: Cell
  exits: (Cell & { side: Side })[]
  /** The neighbour that the entry must open to. */
  ahead?: Cell
  /** Probability of continuing straight in the depth-first carve. */
  straightness?: number
  corner?: number
}

export interface Lattice {
  walls: Polyline[]
  islands: Ring[]
  /** Unique tree route from the entry to each exit, as cell lists. */
  routes: Cell[][]
  center(cell: Cell): Vec2
  vertex(i: number, j: number): Vec2
  /** Whether two neighbouring cells open to one another. */
  joins(a: Cell, b: Cell): boolean
  /** Sill across the passage between two consecutive route cells. */
  sillBetween(a: Cell, b: Cell): Vec2[]
  spout(exit: Cell & { side: Side }): { at: Vec2; direction: Vec2 }
  bounds: { x0: number; y0: number; x1: number; y1: number }
}

const DIRS: [number, number][] = [[1, 0], [0, 1], [-1, 0], [0, -1]]

export function lattice(options: LatticeOptions): Lattice {
  const { cols, rows } = options
  const random = seededRandom(options.seed)
  const index = (i: number, j: number) => j * cols + i
  const solid = new Uint8Array(cols * rows)
  for (const cell of options.solids ?? []) solid[index(cell.i, cell.j)] = 1
  // Union-find groups room cells into one node of the spanning tree.
  const group = Int32Array.from({ length: cols * rows }, (_, i) => i)
  const find = (a: number): number => { while (group[a] !== a) a = group[a] = group[group[a]]; return a }
  const roomOf = new Int32Array(cols * rows).fill(-1)
  ;(options.rooms ?? []).forEach((room, r) => {
    for (let j = room.j; j < room.j + room.h; j++) for (let i = room.i; i < room.i + room.w; i++) {
      roomOf[index(i, j)] = r
      group[find(index(i, j))] = find(index(room.i, room.j))
    }
  })
  const open = new Set<string>()
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const r = roomOf[index(i, j)]
    if (r < 0) continue
    if (i + 1 < cols && roomOf[index(i + 1, j)] === r) open.add(edgeKey(index(i, j), index(i + 1, j)))
    if (j + 1 < rows && roomOf[index(i, j + 1)] === r) open.add(edgeKey(index(i, j), index(i, j + 1)))
  }
  // Depth-first carve over room-merged nodes; a straightness bias makes
  // long, readable water corridors rather than a field of one-cell stubs.
  const visited = new Uint8Array(cols * rows)
  const markVisited = (cell: number) => {
    const root = find(cell)
    for (let k = 0; k < cols * rows; k++) if (find(k) === root) visited[k] = 1
  }
  const cellsOf = (cell: number) => {
    const root = find(cell), members: number[] = []
    for (let k = 0; k < cols * rows; k++) if (find(k) === root) members.push(k)
    return members
  }
  const start = index(options.entry.i, options.entry.j)
  markVisited(start)
  const stack: { cell: number; dir: number }[] = [{ cell: start, dir: -1 }]
  const straightness = options.straightness ?? 0.45
  while (stack.length) {
    const top = stack[stack.length - 1]
    const candidates: { from: number; to: number; dir: number }[] = []
    for (const member of cellsOf(top.cell)) {
      const i = member % cols, j = Math.floor(member / cols)
      DIRS.forEach(([dx, dy], dir) => {
        const ni = i + dx, nj = j + dy
        if (ni < 0 || nj < 0 || ni >= cols || nj >= rows) return
        const next = index(ni, nj)
        if (solid[next] || visited[next]) return
        candidates.push({ from: member, to: next, dir })
      })
    }
    if (!candidates.length) { stack.pop(); continue }
    let choice = candidates[Math.floor(random() * candidates.length)]
    const straight = candidates.filter(c => c.dir === top.dir && c.from === top.cell)
    if (straight.length && random() < straightness) choice = straight[0]
    if (options.ahead && stack.length === 1) choice = candidates.find(c => c.to === index(options.ahead!.i, options.ahead!.j)) ?? choice
    open.add(edgeKey(choice.from, choice.to))
    markVisited(choice.to)
    stack.push({ cell: choice.to, dir: choice.dir })
  }
  return latticeOf(options, solid, open)
}

const edgeKey = (a: number, b: number) => a < b ? `${a}:${b}` : `${b}:${a}`

/**
 * A maze drawn by hand: the water's route in compass runs from the entry
 * ("E5 S4 W4 …"), with a wall between every two cells it does not join.
 */
export function meander(options: LatticeOptions, route: string): Lattice {
  const { cols, rows } = options
  const index = (i: number, j: number) => j * cols + i
  const solid = new Uint8Array(cols * rows)
  for (const cell of options.solids ?? []) solid[index(cell.i, cell.j)] = 1
  const open = new Set<string>()
  for (const room of options.rooms ?? []) for (let j = room.j; j < room.j + room.h; j++) for (let i = room.i; i < room.i + room.w; i++) {
    if (i + 1 < room.i + room.w) open.add(edgeKey(index(i, j), index(i + 1, j)))
    if (j + 1 < room.j + room.h) open.add(edgeKey(index(i, j), index(i, j + 1)))
  }
  const steps: Record<string, [number, number]> = { E: [1, 0], N: [0, 1], W: [-1, 0], S: [0, -1] }
  let { i, j } = options.entry
  for (const run of route.trim().split(/\s+/)) {
    const [di, dj] = steps[run[0]]
    for (let n = Number(run.slice(1)); n > 0; n--) {
      const from = index(i, j)
      i += di; j += dj
      if (i < 0 || j < 0 || i >= cols || j >= rows) throw new RangeError(`Route ${run} leaves the lattice`)
      open.add(edgeKey(from, index(i, j)))
    }
  }
  return latticeOf(options, solid, open)
}

/** Walls, islands and routes of a lattice whose open passages are known. */
function latticeOf(options: LatticeOptions, solid: Uint8Array, open: Set<string>): Lattice {
  const { cols, rows, pitch, origin } = options
  const index = (i: number, j: number) => j * cols + i
  const start = index(options.entry.i, options.entry.j)
  const passable = (a: number, b: number) => open.has(edgeKey(a, b))
  // Routes through the tree (BFS over open passages).
  const routes = options.exits.map(exit => {
    const goal = index(exit.i, exit.j)
    const previous = new Int32Array(cols * rows).fill(-2)
    previous[start] = -1
    const queue = [start]
    for (let head = 0; head < queue.length; head++) {
      const cell = queue[head]
      if (cell === goal) break
      const i = cell % cols, j = Math.floor(cell / cols)
      for (const [dx, dy] of DIRS) {
        const ni = i + dx, nj = j + dy
        if (ni < 0 || nj < 0 || ni >= cols || nj >= rows) continue
        const next = index(ni, nj)
        if (previous[next] !== -2 || !passable(cell, next)) continue
        previous[next] = cell
        queue.push(next)
      }
    }
    if (previous[goal] === -2) throw new Error(`Lattice exit ${exit.i},${exit.j} is unreachable`)
    const route: Cell[] = []
    for (let cell = goal; cell !== -1; cell = previous[cell]) route.push({ i: cell % cols, j: Math.floor(cell / cols) })
    return route.reverse()
  })
  const vertex = (i: number, j: number): Vec2 => [origin[0] + i * pitch, origin[1] + j * pitch]
  // Wall segments on interior lattice lines where no passage exists.
  const adjacency = new Map<string, string[]>()
  const vkey = (i: number, j: number) => `${i},${j}`
  const addSegment = (a: [number, number], b: [number, number]) => {
    const ka = vkey(...a), kb = vkey(...b)
    adjacency.set(ka, [...(adjacency.get(ka) ?? []), kb])
    adjacency.set(kb, [...(adjacency.get(kb) ?? []), ka])
  }
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const a = index(i, j)
    if (i + 1 < cols) {
      const b = index(i + 1, j)
      if (!passable(a, b) && !solid[a] && !solid[b]) addSegment([i + 1, j], [i + 1, j + 1])
    }
    if (j + 1 < rows) {
      const b = index(i, j + 1)
      if (!passable(a, b) && !solid[a] && !solid[b]) addSegment([i, j + 1], [i + 1, j + 1])
    }
  }
  const used = new Set<string>()
  const segKey = (a: string, b: string) => a < b ? `${a}|${b}` : `${b}|${a}`
  const parse = (key: string) => key.split(',').map(Number) as [number, number]
  const chains: [number, number][][] = []
  const walk = (from: string, to: string) => {
    const chain = [parse(from)]
    let previous = from, current = to
    used.add(segKey(from, to))
    for (;;) {
      chain.push(parse(current))
      const next = adjacency.get(current)!
      if (next.length !== 2) break
      const onward = next[0] === previous ? next[1] : next[0]
      if (used.has(segKey(current, onward))) break
      used.add(segKey(current, onward))
      previous = current; current = onward
    }
    chains.push(chain)
  }
  for (const [key, next] of adjacency) if (next.length !== 2) for (const other of next) if (!used.has(segKey(key, other))) walk(key, other)
  for (const [key, next] of adjacency) for (const other of next) if (!used.has(segKey(key, other))) walk(key, other)
  const corner = options.corner ?? pitch * 0.3
  const walls: Polyline[] = chains.map(chain => {
    // Collapse collinear lattice steps before filleting the true corners.
    const compact = chain.filter((point, k) => {
      if (k === 0 || k === chain.length - 1) return true
      const [a, b, c] = [chain[k - 1], point, chain[k + 1]]
      return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) !== 0
    })
    return { points: filleted(compact.map(([i, j]) => vertex(i, j)), corner), closed: false }
  })
  const islands = (options.solids ?? []).map(cell => roundedRect(
    origin[0] + (cell.i + 0.5) * pitch, origin[1] + (cell.j + 0.5) * pitch, pitch + 0.02, pitch + 0.02, pitch * 0.22))
  const center = (cell: Cell): Vec2 => [origin[0] + (cell.i + 0.5) * pitch, origin[1] + (cell.j + 0.5) * pitch]
  return {
    walls, islands, routes, center, vertex,
    joins: (a, b) => passable(index(a.i, a.j), index(b.i, b.j)),
    sillBetween(a, b) {
      if (a.i !== b.i) { const i = Math.max(a.i, b.i); return [vertex(i, a.j), vertex(i, a.j + 1)] }
      const j = Math.max(a.j, b.j); return [vertex(a.i, j), vertex(a.i + 1, j)]
    },
    spout(exit) {
      const { i, j } = exit
      switch (exit.side) {
        case 'south': return { at: [origin[0] + (i + 0.5) * pitch, origin[1]], direction: [0, -1] }
        case 'north': return { at: [origin[0] + (i + 0.5) * pitch, origin[1] + rows * pitch], direction: [0, 1] }
        case 'east': return { at: [origin[0] + cols * pitch, origin[1] + (j + 0.5) * pitch], direction: [1, 0] }
        default: return { at: [origin[0], origin[1] + (j + 0.5) * pitch], direction: [-1, 0] }
      }
    },
    bounds: { x0: origin[0], y0: origin[1], x1: origin[0] + cols * pitch, y1: origin[1] + rows * pitch },
  }
}

/** The ceramic rim follows the lattice boundary with softened corners. */
export function latticeRim(maze: Lattice, radius: number): Ring {
  const { x0, y0, x1, y1 } = maze.bounds
  return roundedRect((x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0, radius)
}

/** Choose sills on a route at the given fractions, avoiding room/island corners. */
export function routeSills(maze: Lattice, route: Cell[], fractions: number[], avoid: (cell: Cell) => boolean): { points: Vec2[]; downstream: Cell }[] {
  const result: { points: Vec2[]; downstream: Cell }[] = []
  let lastIndex = 1
  for (const fraction of fractions) {
    let k = Math.max(lastIndex + 1, Math.round(fraction * (route.length - 1)))
    const { x0, y0, x1, y1 } = maze.bounds
    // A step line must end on a wall or on the straight part of the rim;
    // the rim's rounded corners do not pass through lattice corners.
    const atCorner = (a: Cell, b: Cell) => maze.sillBetween(a, b).some(([x, y]) =>
      (Math.abs(x - x0) < 1e-6 || Math.abs(x - x1) < 1e-6) && (Math.abs(y - y0) < 1e-6 || Math.abs(y - y1) < 1e-6))
    while (k < route.length - 1 && (avoid(route[k - 1]) || avoid(route[k]) || atCorner(route[k - 1], route[k]))) k++
    if (k >= route.length - 1) break
    result.push({ points: maze.sillBetween(route[k - 1], route[k]), downstream: route[k] })
    lastIndex = k
  }
  return result
}

/** A round basin with no inner walls. */
export function roundBasin(name: string, center: Vec2, radius: number, floor: number, wallHeight: number, rimWidth: number, extra: Partial<VesselSpec> = {}): VesselSpec {
  return {
    name, floor, wallHeight, wallWidth: 0.3, rimWidth, outline: circle(center[0], center[1], radius, Math.max(48, Math.ceil(radius * 60))),
    walls: [], islands: [], sills: [], spouts: [], floors: [], planters: [], ...extra,
  }
}

export const along = (origin: Vec2, u: Vec2, v: Vec2, a: number, b: number): Vec2 => [origin[0] + u[0] * a + v[0] * b, origin[1] + u[1] * a + v[1] * b]

/** Descending helical channel around `center`, sweeping `sweep` radians from angle `a0`. */
export function helix(center: Vec2, radius: number, a0: number, sweep: number, z0: number, z1: number): Vec3[] {
  const count = Math.max(8, Math.ceil(Math.abs(sweep) * radius / 0.14))
  return Array.from({ length: count + 1 }, (_, k) => {
    const t = k / count, a = a0 + sweep * t
    return [center[0] + Math.cos(a) * radius, center[1] + Math.sin(a) * radius, z0 + (z1 - z0) * t] as Vec3
  })
}

/** Axle height above the wheel's reach: its rims clear the sump bed and its pots dip. */
export const NORIA_CLEARANCE = 0.1
/** Trough bed below the top of the wheel: under the pots' path as they pour. */
export const NORIA_TROUGH_DROP = 0.47

// ---------------------------------------------------------------------------
// Shared proportions

export const RIM = 0.5
/** Horizontal travel of the source pour, lip to landing (m). */
export const SOURCE_THROW = 0.3

export function source(landing: Vec2, towerOffset: Vec2, lipZ: number, width = 0.44): SourceSpec {
  const length = Math.hypot(towerOffset[0], towerOffset[1])
  // The pour leaves the lip with some forward speed: set the lip back
  // towards the tower so the water lands in the middle of the entry cell.
  const lip: Vec2 = [landing[0] + towerOffset[0] / length * SOURCE_THROW, landing[1] + towerOffset[1] / length * SOURCE_THROW]
  return { tower: [landing[0] + towerOffset[0], landing[1] + towerOffset[1]], lip, lipZ, width }
}

/** Origin that centres `cell` of a lattice on a given landing point. */
export function originFor(landing: Vec2, cell: Cell, pitch: number): Vec2 {
  return [landing[0] - (cell.i + 0.5) * pitch, landing[1] - (cell.j + 0.5) * pitch]
}

/** Companion planting: low shrubs and pebbles beside each authored accent. */
export function withCompanions(build: () => GardenDesign): () => GardenDesign {
  return () => {
    const design = build()
    const extra: GardenDesign['plants'] = []
    design.plants.forEach((plant, i) => {
      if (plant.kind === 'stones') return
      const angle = i * 2.1 + 0.6
      extra.push({ kind: i % 2 ? 'fern' : 'rosemary', at: [plant.at[0] + Math.cos(angle) * 0.9, plant.at[1] + Math.sin(angle) * 0.9], scale: plant.scale * 0.6 })
      extra.push({ kind: 'stones', at: [plant.at[0] - Math.cos(angle) * 0.7, plant.at[1] - Math.sin(angle) * 0.7], scale: 0.55 })
    })
    design.plants.push(...extra)
    return design
  }
}
