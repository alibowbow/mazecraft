import type { Edge, GardenLayout } from '../layout'
import { pathLength } from '../layout'
import { rasterize, regionContains, type Region, type Vec2 } from '../polygon'
import {
  GATE_BUCKET_DEPTH, GATE_BUCKET_RADIUS, SPOUT_WHEEL_DROP, TILE_HEIGHT, TILE_SHARE, TIPPER_ARM, TIPPER_NODE, TIPPER_RADIUS, TIPPER_REST, TIPPER_TAIL, TIPPER_TIPPED, mouthShare, paddleCount, strikesNoria, tipperPoint,
} from '../mechanics'
import { GateBody, ScoopBody, TileRow, pailShape, seesawShape } from './chain'
import { OpenChannel } from './channel'
import { BucketWheel, NoriaWheel, PaddleWheel, ScrewLift, SiphonPipe } from './machines'
import { DRY, G, OVERFALL, RHO, ShallowWaterGrid } from './shallowWater'
import { TipperBody } from './tipper'

/** Plan resolution of the basin grids (m): two field texels per cell. */
export const GRID_CELL = 0.1
/** Supply at 1× inflow (m³/s): a generous garden cascade, 40 litres a second. */
export const SOURCE_FLOW = 0.04
/**
 * Beds fall gently towards their outlet, like a garden rill: water runs off
 * as a sheet instead of ponding over the whole bed before it can spill.
 */
export const BED_SLOPE = 0.03
export const BED_RISE_MAX = 0.15
/** Physics tick (s); the grids sub-step further when the flow is fast. */
export const TICK = 1 / 120
/** Longest the basins lag behind the tick: one display frame (s). */
const BASIN_STEP = 1 / 60
/** Radius over which falling water spreads as it lands (m). */
const LANDING_BLUR = 0.14
/** A lift's sump: how far below its rim the overflow pipe opens, and the pipe's girth (m). */
const SUMP_FREEBOARD = 0.2, SUMP_PIPE = 1.5
/** Share of a lip's width its sheet still has when it lands (it necks in as it falls). */
const SHEET = 0.8

/** Noria pots: centre inset from the rim, radial depth, tangential width, axial depth. */
export const NORIA_POT = { inset: 0.12, depth: 0.24, width: 0.3, reach: 0.36 }
export const NORIA_POTS = 18
export const NORIA_SPILL = 0.13
/** Seconds over which a noria feels the water arriving, and the flow that fully engages its motor (m³/s). */
const FEED_MEMORY = 1.8, FEED_ENGAGES = 0.004
/** Rim speed a noria's motor settles at under a full load (m/s). */
export const NORIA_RIM_SPEED = 1.1
/** Archimedes screws: flight pitch (m) and turning speed under load (rev/s). */
export const SCREW_PITCH = 0.6
export const SCREW_TURNS = 0.95

export interface Domain {
  vessel: number
  grid: ShallowWaterGrid
  top: number
  /** Pool of each cell (-1 for walls and outside); the grid's zones. */
  poolOf: Int32Array
  /** Cells of each pool of this vessel, keyed by pool index. */
  pools: Map<number, Int32Array>
  /** Where the basin stands in plan: 0 beside it, 1 over it, 2 on its outline. */
  cover: Uint8Array
  /** Time the grid still has to catch up with the garden (s). */
  behind: number
}

interface Lip { edge: number; domain: number; cells: Int32Array; dir: Vec2; width: number; crest: number; z: number; at: Vec2; tipper: number; wheel: number }
interface Notch { edge: number; domain: number; cells: Int32Array; dir: Vec2; width: number; crest: number; channel: number; gate: number }
interface Sink { edge: number; domain: number; cells: Int32Array; crest: number; perimeter: number }
/** The faces through which a weir's crest cells pour into the pool below, and which way each looks. */
interface Weir { edge: number; domain: number; cells: Int32Array; facesX: Int32Array; signX: Int8Array; facesY: Int32Array; signY: Int8Array }

/**
 * Water in the air between a lip and the surface it falls onto, a fixed
 * record per parcel: arrival, domain, x, y, vx, vy, volume, and the strip
 * it lands on (width, axis x, y). A domain below zero is a tipping vessel
 * (-1 for the first one) that the water falls into on its way.
 */
const PARCEL = 10

const add = (a: Vec2, b: Vec2, s: number): Vec2 => [a[0] + b[0] * s, a[1] + b[1] * s]

function distanceToPolyline(x: number, y: number, points: readonly Vec2[]): number {
  let best = Infinity
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i]
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2))
    best = Math.min(best, Math.hypot(x - ax - dx * t, y - ay - dy * t))
  }
  return best
}

/** Which cells of a grid lie over some regions: 0 none of it, 1 all of it, 2 across an outline. */
function coverOf(regions: readonly Region[], grid: { x0: number; y0: number; cell: number; width: number; height: number }): Uint8Array {
  const cover = new Uint8Array(grid.width * grid.height)
  for (const region of regions) rasterize(region, grid, c => { cover[c] = 1 })
  for (const region of regions) for (const ring of [region.outer, ...region.holes]) ring.forEach(([bx, by], k) => {
    const [ax, ay] = ring[(k || ring.length) - 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / grid.cell * 4))
    for (let s = 0; s <= n; s++) {
      const i = Math.floor((ax + (bx - ax) * s / n - grid.x0) / grid.cell), j = Math.floor((ay + (by - ay) * s / n - grid.y0) / grid.cell)
      if (i >= 0 && j >= 0 && i < grid.width && j < grid.height) cover[j * grid.width + i] = 2
    }
  })
  return cover
}

/**
 * The whole garden as one coupled physical system: a shallow-water grid per
 * basin, open channels, free jets, tipping tubes, bucket and paddle wheels,
 * motor-driven norias and bell siphons. Every transfer moves a volume from
 * one store to another in the same tick, so
 * injected = stored + drained + escaped holds to round-off.
 */
export class PhysicsWorld {
  readonly domains: Domain[] = []
  readonly lips: Lip[] = []
  readonly notches: Notch[] = []
  readonly drains: Sink[] = []
  readonly weirs: Weir[] = []
  readonly channels: OpenChannel[] = []
  /** Channel of each transport edge (chute, noria trough), by edge index. */
  readonly channelOf: Int32Array
  readonly tippers: TipperBody[] = []
  readonly bucketWheels: (BucketWheel | null)[] = []
  readonly paddleWheels: (PaddleWheel | null)[] = []
  private readonly paddleCells: { domain: number; cells: Int32Array }[] = []
  private readonly wheelFed: Uint8Array
  /** Per lift: a noria wheel or an Archimedes screw. */
  readonly norias: (NoriaWheel | ScrewLift)[] = []
  readonly noriaIntakes: { domain: number; cells: Int32Array; trough: number; pourCell: number }[] = []
  /** Per lift: water arriving in its sump (m³/s, smoothed), what came this tick (m³) and the blow of what fell on its floats (N·m·s). */
  readonly liftFeeds: Float64Array
  private readonly liftFed: Float64Array
  private readonly liftBlows: Float64Array
  readonly siphons: SiphonPipe[] = []
  /** Sluice gates, domino rows and tipping vessels (see chain.ts). */
  readonly gates: GateBody[] = []
  readonly tiles: TileRow[] = []
  readonly scoops: ScoopBody[] = []
  /** Bucket wheel under each siphon's mouth, or -1. */
  private readonly siphonWheel: number[] = []
  readonly siphonIntakes: { domain: number; cells: Int32Array; pool: Int32Array }[] = []
  private parcels = new Float64Array(PARCEL * 256)
  private parcelCount = 0
  /** What `surfaceBelow` last found: the domain and the height of its surface. */
  private hitDomain = -1
  private hitScoop = -1
  private hitTime = 0
  private hitSurface = 0
  private walled = false
  private overfallSpeed = 0
  /** Domain and cells of each pool. */
  private readonly poolDomain: Int32Array
  private readonly poolCells: Int32Array[] = []
  /** Smoothed discharge of each edge (m³/s). */
  readonly discharge: Float64Array
  private readonly rawFlow: Float64Array
  readonly liftRates: Float64Array
  readonly tipperPours: Float64Array
  /** Per gate: flow under and over its blade (m³/s, smoothed over a few ticks). */
  readonly gateFlow: Float64Array
  private readonly scoop = new Float64Array(64)
  time = 0
  injected = 0
  drained = 0
  escaped = 0
  sourceRate = 0
  drainRate = 0

  constructor(readonly layout: GardenLayout, readonly dx = GRID_CELL, origin?: Vec2) {
    const { bounds } = layout
    const gx0 = origin?.[0] ?? bounds.minX - 2.2, gy0 = origin?.[1] ?? bounds.minY - 2.2
    this.discharge = new Float64Array(layout.edges.length)
    this.rawFlow = new Float64Array(layout.edges.length)
    this.channelOf = new Int32Array(layout.edges.length).fill(-1)
    this.liftRates = new Float64Array(layout.lifts.length)
    this.liftFeeds = new Float64Array(layout.lifts.length)
    this.liftFed = new Float64Array(layout.lifts.length)
    this.liftBlows = new Float64Array(layout.lifts.length)
    this.tipperPours = new Float64Array(layout.tippers.length)
    this.gateFlow = new Float64Array(layout.gates.length * 2)
    layout.vessels.forEach(vessel => this.domains.push(this.buildDomain(vessel.index, gx0, gy0)))
    this.poolDomain = Int32Array.from(layout.pools, pool => this.domains.findIndex(domain => domain.pools.has(pool.index)))
    for (const pool of layout.pools) this.poolCells.push(this.domains[this.poolDomain[pool.index]]?.pools.get(pool.index) ?? new Int32Array(0))
    // Transport channels: chutes and noria troughs.
    for (const edge of layout.edges) {
      if (edge.kind !== 'chute' && edge.kind !== 'lift') continue
      const width = edge.kind === 'lift' ? layout.lifts[edge.lift!].width * 0.9 : edge.width
      this.channelOf[edge.index] = this.channels.length
      this.channels.push(new OpenChannel(edge.path!, width))
    }
    for (const notch of this.notches) {
      notch.channel = this.channelOf[notch.edge]
      notch.gate = layout.gates.findIndex(gate => gate.edge === notch.edge)
    }
    for (const gate of layout.gates) this.gates.push(new GateBody({
      width: gate.width, blade: gate.blade, travel: gate.travel, bladeMass: 15, bucketMass: 4, radius: GATE_BUCKET_RADIUS, depth: GATE_BUCKET_DEPTH, leak: 0.0011,
    }))
    for (const run of layout.tiles) {
      const channel = this.channels[this.channelOf[run.edge]]
      this.tiles.push(new TileRow({ height: TILE_HEIGHT, width: channel.width * TILE_SHARE, mass: 1.6, righting: 0.4, flat: 1.32 }, channel, run.at))
    }
    for (const scoop of layout.scoops) this.scoops.push(new ScoopBody((scoop.kind === 'pail' ? pailShape : seesawShape)(scoop.size, scoop.width)))
    const shape = { arm: TIPPER_ARM, tail: TIPPER_TAIL, radius: TIPPER_RADIUS, rest: TIPPER_REST, tipped: TIPPER_TIPPED, node: TIPPER_NODE }
    for (let i = 0; i < layout.tippers.length; i++) this.tippers.push(new TipperBody(shape))
    this.wheelFed = new Uint8Array(layout.wheels.length)
    for (const wheel of layout.wheels) {
      this.bucketWheels.push(wheel.overshot ? new BucketWheel(wheel.radius, wheel.width, paddleCount(wheel)) : null)
      this.paddleWheels.push(wheel.overshot ? null : new PaddleWheel(wheel.radius, wheel.width))
      const domain = wheel.overshot ? -1 : this.poolDomain[layout.edges[wheel.edge].a]
      this.paddleCells.push({ domain, cells: domain >= 0 ? this.cellsUnder(domain, wheel) : new Int32Array(0) })
    }
    for (const lift of layout.lifts) {
      const domain = this.poolDomain[lift.pool]
      if (lift.kind === 'screw') {
        this.norias.push(new ScrewLift(lift.length ?? 4, lift.radius, SCREW_PITCH, lift.incline ?? Math.PI / 6, SCREW_TURNS))
        const sump = layout.pools[lift.pool]
        this.drains.push({ edge: -1, domain, cells: this.domains[domain].pools.get(lift.pool)!, crest: sump.brim - SUMP_FREEBOARD, perimeter: SUMP_PIPE })
        this.noriaIntakes.push({ domain, cells: this.cellsNear(domain, lift.center, 0.5), trough: this.channelOf[lift.edge], pourCell: 0 })
        continue
      }
      const potRadius = lift.radius - NORIA_POT.inset
      const capacity = NORIA_POT.width * NORIA_POT.reach * NORIA_POT.depth
      this.norias.push(new NoriaWheel(lift.radius, potRadius, NORIA_POT.depth, capacity, NORIA_POTS, NORIA_SPILL, NORIA_RIM_SPEED))
      const grid = this.domains[domain].grid
      // The pots dip on the trough side of the wheel, under its axle.
      const [dx, dy] = lift.direction, ax = -dy, ay = dx
      const start = lift.path[0]
      const side = Math.sign((start[0] - lift.center[0]) * ax + (start[1] - lift.center[1]) * ay) || 1
      const cells: number[] = []
      for (let c = 0; c < grid.count; c++) {
        if (grid.solid[c]) continue
        const [x, y] = grid.centre(c)
        const along = (x - lift.center[0]) * dx + (y - lift.center[1]) * dy
        const across = ((x - lift.center[0]) * ax + (y - lift.center[1]) * ay) * side
        if (Math.abs(along) < 0.55 && across > lift.width / 2 - 0.1 && across < lift.width / 2 + NORIA_POT.reach + 0.15) cells.push(c)
      }
      // The sump's overflow pipe: whatever the pots cannot keep up with.
      const sump = layout.pools[lift.pool]
      this.drains.push({ edge: -1, domain, cells: this.domains[domain].pools.get(lift.pool)!, crest: sump.brim - SUMP_FREEBOARD, perimeter: SUMP_PIPE })
      const trough = this.channelOf[lift.edge]
      const pour = this.noriaPour(lift.index)
      this.noriaIntakes.push({ domain, cells: Int32Array.from(cells.length ? cells : this.cellsNear(domain, lift.center, 0.6)), trough, pourCell: this.channels[trough].cellNear(pour[0], pour[1]) })
    }
    for (const siphon of layout.siphons) {
      const edge = layout.edges[siphon.edge]
      this.siphons.push(new SiphonPipe(pathLength(siphon.path), siphon.diameter * 0.55, siphon.path[siphon.path.length - 1][2], edge.trigger!, edge.crest))
      const domain = this.poolDomain[siphon.pool]
      this.siphonWheel.push(layout.wheels.findIndex(wheel => wheel.edge === siphon.edge))
      this.siphonIntakes.push({ domain, cells: this.cellsNear(domain, siphon.at, siphon.diameter * 1.9), pool: this.domains[domain].pools.get(siphon.pool)! })
    }
  }

  /** Where a noria's pots pour: over the trough, beside the top of the wheel. */
  noriaPour(index: number): [number, number, number] {
    const lift = this.layout.lifts[index]
    if (lift.kind === 'screw') {
      const run = (lift.length ?? 4) * Math.cos(lift.incline ?? 0.5)
      return [lift.center[0] + lift.direction[0] * run, lift.center[1] + lift.direction[1] * run, lift.hub + (lift.length ?? 4) * Math.sin(lift.incline ?? 0.5)]
    }
    const [dx, dy] = lift.direction, ax = -dy, ay = dx, start = lift.path[0]
    const side = Math.sign((start[0] - lift.center[0]) * ax + (start[1] - lift.center[1]) * ay) || 1
    const across = side * (lift.width / 2 + 0.03 + NORIA_POT.reach / 2)
    return [lift.center[0] + ax * across, lift.center[1] + ay * across, lift.hub + lift.radius - NORIA_POT.inset - NORIA_POT.depth / 2]
  }

  /** The water an undershot wheel's paddles sweep: as wide as the wheel, as long as the chord they dip through. */
  private cellsUnder(domain: number, { center, direction: [dx, dy], radius, width }: GardenLayout['wheels'][number]): Int32Array {
    const { grid } = this.domains[domain], cells: number[] = []
    this.cellsAround(grid, [center], Math.hypot(radius, width), (c, x, y) => {
      const along = (x - center[0]) * dx + (y - center[1]) * dy, across = (y - center[1]) * dx - (x - center[0]) * dy
      if (!grid.solid[c] && Math.abs(along) <= radius * 0.8 && Math.abs(across) <= width / 2) cells.push(c)
    })
    return cells.length ? Int32Array.from(cells) : this.cellsNear(domain, center, 0.3)
  }

  private cellsNear(domain: number, [x, y]: Vec2, radius: number): Int32Array {
    const grid = this.domains[domain].grid, cells: number[] = []
    for (let c = 0; c < grid.count; c++) {
      if (grid.solid[c]) continue
      const [cx, cy] = grid.centre(c)
      if (Math.hypot(cx - x, cy - y) <= radius) cells.push(c)
    }
    if (!cells.length) {
      let best = -1, distance = Infinity
      for (let c = 0; c < grid.count; c++) {
        if (grid.solid[c]) continue
        const [cx, cy] = grid.centre(c), d = Math.hypot(cx - x, cy - y)
        if (d < distance) { distance = d; best = c }
      }
      if (best >= 0) cells.push(best)
    }
    return Int32Array.from(cells)
  }

  private buildDomain(vessel: number, gx0: number, gy0: number): Domain {
    const { layout, dx } = this
    const compiled = layout.vessels[vessel], spec = compiled.spec
    const openings = layout.edges.filter(edge => (edge.kind === 'spout' || edge.kind === 'chute') && layout.pools[edge.a].vessel === vessel)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    const grow = (x: number, y: number) => { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y) }
    for (const region of compiled.footprint) for (const [x, y] of region.outer) grow(x, y)
    for (const edge of openings) {
      const end = edge.kind === 'spout' ? edge.lipEnd! : add(edge.points[0], edge.normal, spec.rimWidth / 2)
      grow(end[0] + edge.width, end[1] + edge.width); grow(end[0] - edge.width, end[1] - edge.width)
    }
    const i0 = Math.floor((minX - 0.3 - gx0) / dx), j0 = Math.floor((minY - 0.3 - gy0) / dx)
    const nx = Math.ceil((maxX + 0.3 - gx0) / dx) - i0, ny = Math.ceil((maxY + 0.3 - gy0) / dx) - j0
    const grid = new ShallowWaterGrid({ x0: gx0 + i0 * dx, y0: gy0 + j0 * dx, dx, nx, ny })
    const poolOf = grid.zone.fill(-1)
    const raster = { x0: grid.x0, y0: grid.y0, cell: dx, width: nx, height: ny }
    for (const pool of layout.pools) {
      if (pool.vessel !== vessel) continue
      rasterize(pool.region, raster, c => { poolOf[c] = pool.index; grid.solid[c] = 0; grid.bed[c] = pool.floor })
    }
    // Weirs: a one-cell crest along each step line. Between two neighbouring
    // cells on either side of the line, one is always within half a cell of
    // it, so a crest a little wider than that has no gap at any angle.
    const crestOf = new Int32Array(grid.count).fill(-1)
    for (const sill of compiled.sills) {
      const edge = layout.edges[sill.edge]
      this.cellsAround(grid, edge.points, dx, (c, x, y) => {
        if (distanceToPolyline(x, y, edge.points) > dx * 0.6) return
        if (grid.solid[c]) {
          // A cell centred on the step line itself falls in neither pool.
          const point: Vec2 = [x, y]
          if (!compiled.interior.some(region => regionContains(region, point)) || compiled.walls.some(region => regionContains(region, point))) return
          grid.solid[c] = 0; poolOf[c] = edge.a; grid.bed[c] = edge.crest
        } else {
          // The line may reach through a slim wall into another channel.
          if (poolOf[c] !== edge.a && poolOf[c] !== edge.b) return
          grid.bed[c] = Math.max(grid.bed[c], edge.crest)
        }
        crestOf[c] = edge.index
      })
    }
    // Spout and chute notches: a channel at crest height through the rim.
    for (const edge of openings) {
      const at = edge.points[0], dir = edge.normal, across: Vec2 = [-dir[1], dir[0]]
      const end = edge.kind === 'spout' ? Math.hypot(edge.lipEnd![0] - at[0], edge.lipEnd![1] - at[1]) : spec.rimWidth / 2
      const lip: number[] = []
      this.cellsAround(grid, [at, add(at, dir, end)], edge.width + spec.rimWidth + 0.3, (c, x, y) => {
        const s = (x - at[0]) * dir[0] + (y - at[1]) * dir[1], t = (x - at[0]) * across[0] + (y - at[1]) * across[1]
        if (Math.abs(t) > edge.width / 2 || s < -(spec.rimWidth / 2 + 0.3) || s > end) return
        // Behind the rim only the gap at its foot is opened, never a wall that ends there.
        if (s < -spec.rimWidth / 2 && (poolOf[c] >= 0 || compiled.walls.some(region => regionContains(region, [x, y])))) return
        grid.solid[c] = 0; grid.bed[c] = edge.crest; poolOf[c] = edge.a
        if (s > end - dx) lip.push(c)
      })
      if (!lip.length) continue
      const cells = Int32Array.from(lip)
      if (edge.kind === 'spout') {
        this.lips.push({
          edge: edge.index, domain: this.domains.length, cells, dir, width: edge.width, crest: edge.crest, z: edge.crest, at: edge.lipEnd!,
          tipper: edge.tipper ?? -1, wheel: layout.wheels.findIndex(wheel => wheel.edge === edge.index && wheel.overshot),
        })
      } else this.notches.push({ edge: edge.index, domain: this.domains.length, cells, dir, width: edge.width, crest: edge.crest, channel: -1, gate: -1 })
    }
    // Water passes from pool to pool over crests only: wherever else cells of
    // two pools touch, past the end of a step or a slim wall, the face is shut.
    const joined = (c: number, n: number) => {
      const p = poolOf[c], q = poolOf[n]
      if (p === q) return true
      for (const sill of [crestOf[c], crestOf[n]]) if (sill >= 0) {
        const { a, b } = layout.edges[sill]
        if ((p === a && q === b) || (p === b && q === a)) return true
      }
      return false
    }
    for (let c = nx; c < grid.count; c++) {
      if (grid.solid[c]) continue
      if (!grid.solid[c - 1] && !joined(c, c - 1)) grid.shutX[c] = 1
      if (!grid.solid[c - nx] && !joined(c, c - nx)) grid.shutY[c] = 1
    }
    for (const sill of compiled.sills) this.weirs.push(this.weirFaces(grid, layout.edges[sill.edge], crestOf))
    this.slopeBeds(grid, poolOf, vessel)
    for (let c = 0; c < grid.count; c++) if (grid.solid[c]) grid.bed[c] = compiled.top
    const pools = new Map<number, Int32Array>()
    for (const pool of layout.pools) if (pool.vessel === vessel) {
      const cells: number[] = []
      for (let c = 0; c < grid.count; c++) if (poolOf[c] === pool.index) cells.push(c)
      pools.set(pool.index, Int32Array.from(cells))
    }
    for (const edge of layout.edges) {
      if (edge.kind !== 'drain' || layout.pools[edge.a].vessel !== vessel) continue
      const cells: number[] = []
      this.cellsAround(grid, edge.points, 0.4, (c, x, y) => {
        if (!grid.solid[c] && Math.hypot(x - edge.points[0][0], y - edge.points[0][1]) <= 0.35) cells.push(c)
      })
      this.drains.push({ edge: edge.index, domain: this.domains.length, cells: Int32Array.from(cells), crest: edge.crest, perimeter: edge.width })
    }
    grid.prepare()
    return { vessel, grid, top: compiled.top, pools, poolOf, cover: coverOf(compiled.footprint, raster), behind: 0 }
  }

  /** Visit the cells whose centres lie within `margin` of the box around some points. */
  private cellsAround(grid: ShallowWaterGrid, points: readonly Vec2[], margin: number, visit: (cell: number, x: number, y: number) => void): void {
    const { x0, y0, dx, nx, ny } = grid
    const xs = points.map(point => point[0]), ys = points.map(point => point[1])
    const i0 = Math.max(0, Math.floor((Math.min(...xs) - margin - x0) / dx)), i1 = Math.min(nx - 1, Math.floor((Math.max(...xs) + margin - x0) / dx))
    const j0 = Math.max(0, Math.floor((Math.min(...ys) - margin - y0) / dx)), j1 = Math.min(ny - 1, Math.floor((Math.max(...ys) + margin - y0) / dx))
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) visit(j * nx + i, x0 + (i + 0.5) * dx, y0 + (j + 0.5) * dx)
  }

  /** The faces between a weir's crest cells and the pool below it: their flow is the weir's discharge. */
  private weirFaces(grid: ShallowWaterGrid, edge: Edge, crestOf: Int32Array): Weir {
    const { nx } = grid
    const cells: number[] = [], facesX: number[] = [], signX: number[] = [], facesY: number[] = [], signY: number[] = []
    const below = (c: number) => !grid.solid[c] && crestOf[c] !== edge.index && grid.zone[c] === edge.b
    for (let c = 0; c < grid.count; c++) {
      if (crestOf[c] !== edge.index) continue
      cells.push(c)
      if (below(c - 1)) { facesX.push(c); signX.push(-1) }
      if (below(c + 1)) { facesX.push(c + 1); signX.push(1) }
      if (below(c - nx)) { facesY.push(c); signY.push(-1) }
      if (below(c + nx)) { facesY.push(c + nx); signY.push(1) }
    }
    return {
      edge: edge.index, domain: this.domains.length, cells: Int32Array.from(cells),
      facesX: Int32Array.from(facesX), signX: Int8Array.from(signX), facesY: Int32Array.from(facesY), signY: Int8Array.from(signY),
    }
  }

  /**
   * Raise each running pool's bed with its path distance to the nearest
   * outlet (weir, spout, chute or drain). Tanks feeding a noria or siphon
   * stay level.
   */
  private slopeBeds(grid: ShallowWaterGrid, poolOf: Int32Array, vessel: number): void {
    const { layout } = this
    const { nx, ny } = grid
    const crest = new Uint8Array(grid.count)
    for (let c = 0; c < grid.count; c++) if (poolOf[c] >= 0 && grid.bed[c] > layout.pools[poolOf[c]].floor + 1e-6) crest[c] = 1
    for (const pool of layout.pools) {
      if (pool.vessel !== vessel) continue
      if (layout.edges.some(edge => edge.a === pool.index && (edge.kind === 'lift' || edge.kind === 'siphon'))) continue
      const outlets = layout.edges.filter(edge => edge.a === pool.index)
      const distance = new Float64Array(grid.count).fill(Infinity)
      const queue: number[] = []
      for (let c = 0; c < grid.count; c++) {
        if (poolOf[c] !== pool.index || grid.solid[c]) continue
        const [x, y] = grid.centre(c)
        const near = outlets.some(edge => edge.kind === 'sill'
          ? distanceToPolyline(x, y, edge.points) < 0.3
          : Math.hypot(x - edge.points[0][0], y - edge.points[0][1]) < (edge.kind === 'drain' ? 0.5 : 0.45 + edge.width / 2))
        if (near) { distance[c] = 0; queue.push(c) }
      }
      // Breadth-first relaxation (8-neighbour chamfer) within the pool.
      for (let head = 0; head < queue.length; head++) {
        const c = queue[head], i = c % nx, j = (c - i) / nx
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue
          const ni = i + di, nj = j + dj
          if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue
          const n = nj * nx + ni
          if (poolOf[n] !== pool.index || grid.solid[n]) continue
          // Not through the crack between two wall cells that touch at a corner.
          if (di && dj && (grid.solid[c + di] || grid.solid[c + dj * nx])) continue
          const next = distance[c] + (di && dj ? Math.SQRT2 : 1) * this.dx
          if (next < distance[n] - 1e-9) { distance[n] = next; queue.push(n) }
        }
      }
      for (let c = 0; c < grid.count; c++) {
        if (poolOf[c] !== pool.index || crest[c] || !Number.isFinite(distance[c])) continue
        grid.bed[c] = pool.floor + Math.min(BED_RISE_MAX, BED_SLOPE * distance[c])
      }
    }
  }

  /**
   * Find the first surface below `z` under the plan point: a basin's water
   * or bed, or the top of a wall (from which the water splashes into that
   * basin). A point already under water is met where it is. The answer is
   * left in `hitDomain` and `hitSurface`; `walled` tells that a wall rises
   * there higher than `z`.
   */
  private surfaceBelow(x: number, y: number, z: number, except: number): boolean {
    this.hitDomain = -1; this.walled = false
    for (let d = 0; d < this.domains.length; d++) {
      if (d === except) continue
      const domain = this.domains[d], { grid } = domain
      const cell = grid.cellAt(x, y)
      if (cell < 0) continue
      let surface = domain.top
      if (!grid.solid[cell]) surface = grid.bed[cell] + grid.h[cell]
      else if (domain.cover[cell] === 0) continue
      else if (domain.cover[cell] === 2 && !this.layout.vessels[domain.vessel].footprint.some(region => regionContains(region, [x, y]))) continue
      if (surface >= z - 1e-3) {
        if (grid.solid[cell]) this.walled = true
        else if (grid.bed[cell] < z) { this.hitDomain = d; this.hitSurface = z }
      }
      else if (this.hitDomain < 0 || surface > this.hitSurface) { this.hitDomain = d; this.hitSurface = surface }
    }
    return this.hitDomain >= 0
  }

  /**
   * Launch water from (x, y, z) with horizontal velocity (vx, vy): it lands
   * where gravity takes it, over a strip `width` wide along (ax, ay). Water
   * off a spout never falls back into the basin it left (`except`).
   */
  private launch(x: number, y: number, z: number, vx: number, vy: number, volume: number, width = 0, ax = 1, ay = 0, except = -1, slow = 1, from = -1): void {
    if (volume <= 0) return
    if (this.scoops.length && this.overScoop(x, y, z, vx, vy, from)) {
      this.addParcel(this.hitTime, -1 - this.hitScoop, x + vx * this.hitTime, y + vy * this.hitTime, vx, vy, volume, width, ax, ay)
      return
    }
    if (this.norias.length && this.ontoNoria(x, y, z, vx, vy, volume)) return
    // Follow the arc no more than a cell at a time, until something stands
    // as high as the water has sunk, or a wall higher still turns it back.
    const stride = Math.min(0.05, this.dx / Math.max(1e-3, Math.hypot(vx, vy))), ground = Math.sqrt(2 * Math.max(0, z) / G) + stride
    let time = 0, under = this.surfaceBelow(x, y, z, except) ? this.hitDomain : -1
    for (;;) {
      time += stride
      if (time > ground) { this.escaped += volume; return }
      const found = this.surfaceBelow(x + vx * time, y + vy * time, z, except)
      if (this.walled && under >= 0) { time -= stride; break }
      if (!found) continue
      under = this.hitDomain
      const fall = Math.sqrt(2 * (z - this.hitSurface) / G)
      if (fall <= time) { time = Math.max(fall, time - stride); break }
    }
    this.addParcel(time * slow, under, x + vx * time, y + vy * time, vx, vy, volume, width, ax, ay)
  }

  /**
   * Water that falls on a noria's floats drives them down, rides them to the
   * foot of the wheel and runs into the sump with it.
   */
  private ontoNoria(x: number, y: number, z: number, vx: number, vy: number, volume: number): boolean {
    for (const lift of this.layout.lifts) {
      const time = strikesNoria(lift, x, y, z, vx, vy)
      if (time < 0) continue
      const wheel = this.norias[lift.index] as NoriaWheel, [dx, dy] = lift.direction, R = lift.radius
      const a = (x + vx * time - lift.center[0]) * dx + (y + vy * time - lift.center[1]) * dy, up = z - G / 2 * time * time - lift.hub
      const arriving = ((vx * dx + vy * dy) * -up - G * time * a) / R, rim = wheel.speed * R
      // The blow, then the weight of the water riding down on the floats.
      const foot = lift.base + 0.25, ridden = Math.max(0, lift.hub + up - foot)
      this.liftBlows[lift.index] += RHO * volume * (Math.max(0, arriving - rim) * 0.8 * R + G * ridden * 0.6 / Math.max(wheel.speed, 0.15))
      const out = -Math.sqrt(Math.max(0, R * R - (lift.hub - foot) ** 2)), px = lift.center[0] + dx * out, py = lift.center[1] + dy * out
      if (!this.surfaceBelow(px, py, foot + 0.3, -1)) continue
      this.addParcel(time + ridden / Math.max(0.6, rim), this.hitDomain, px, py, dx * Math.max(0.5, rim), dy * Math.max(0.5, rim), volume, lift.width * SHEET, -dy, dx)
      return true
    }
    return false
  }

  private addParcel(delay: number, domain: number, x: number, y: number, vx: number, vy: number, volume: number, width: number, ax: number, ay: number): void {
    if ((this.parcelCount + 1) * PARCEL > this.parcels.length) {
      const grown = new Float64Array(this.parcels.length * 2)
      grown.set(this.parcels)
      this.parcels = grown
    }
    const { parcels } = this, p = this.parcelCount++ * PARCEL
    parcels[p] = this.time + delay; parcels[p + 1] = domain
    parcels[p + 2] = x; parcels[p + 3] = y; parcels[p + 4] = vx; parcels[p + 5] = vy
    parcels[p + 6] = volume; parcels[p + 7] = width; parcels[p + 8] = ax; parcels[p + 9] = ay
  }

  /**
   * Does water launched like this fall through the mouth of a tipping
   * vessel first? Leaves the highest one it meets in `hitScoop` and the
   * time it takes in `hitTime`.
   */
  private overScoop(x: number, y: number, z: number, vx: number, vy: number, except: number): boolean {
    this.hitScoop = -1
    for (let i = 0; i < this.scoops.length; i++) {
      if (i === except) continue
      const { at, z: pivot, direction: [dx, dy], kind, size, width } = this.layout.scoops[i]
      const mouth = pivot + size * (kind === 'pail' ? 0.24 : 0.48)
      if (mouth >= z) continue
      const time = Math.sqrt(2 * (z - mouth) / G), px = x + vx * time - at[0], py = y + vy * time - at[1]
      const along = px * dx + py * dy, across = py * dx - px * dy
      if (Math.abs(across) > width / 2 || along > size * (kind === 'pail' ? 0.38 : 0.68) || along < -size * (kind === 'pail' ? 0.2 : 0.68)) continue
      if (this.hitScoop < 0 || time < this.hitTime) { this.hitScoop = i; this.hitTime = time }
    }
    return this.hitScoop >= 0
  }

  /** Water arriving at a tipping vessel: into the tray under it, or off its back if it hangs tipped. */
  private catchInScoop(i: number, x: number, y: number, vx: number, vy: number, volume: number, width: number, ax: number, ay: number): void {
    const place = this.layout.scoops[i], body = this.scoops[i], [dx, dy] = place.direction
    if (place.kind === 'seesaw') {
      // The divider parts the sheet between the two trays.
      const along = (x - place.at[0]) * dx + (y - place.at[1]) * dy, half = Math.max(0.02, width / 2 * Math.abs(ax * dx + ay * dy))
      const right = Math.max(0, Math.min(1, (along + half - body.trays[1].lips[0]) / (2 * half)))
      body.trays[1].volume += volume * right; body.trays[0].volume += volume * (1 - right)
      return
    }
    const caught = volume * Math.max(0, Math.min(1, (0.95 - body.angle) / 0.5))
    body.trays[0].volume += caught
    this.launch(x, y, place.z + place.size * 0.22, vx * 0.5, vy * 0.5, volume - caught, width, ax, ay, -1, 1, i)
  }

  /** Parcels whose time has come join the water they fall onto. */
  private land(): void {
    for (let k = this.parcelCount - 1; k >= 0; k--) {
      // Water glancing off a pail is launched anew, which may grow the store.
      const { parcels } = this, p = k * PARCEL
      if (parcels[p] > this.time) continue
      const domain = parcels[p + 1], x = parcels[p + 2], y = parcels[p + 3], vx = parcels[p + 4], vy = parcels[p + 5]
      const volume = parcels[p + 6], width = parcels[p + 7], ax = parcels[p + 8], ay = parcels[p + 9]
      const last = --this.parcelCount * PARCEL
      if (last !== p) for (let n = 0; n < PARCEL; n++) parcels[p + n] = parcels[last + n]
      if (domain < 0) this.catchInScoop(-1 - domain, x, y, vx, vy, volume, width, ax, ay)
      else {
        for (let i = 0; i < this.noriaIntakes.length; i++) if (this.noriaIntakes[i].domain === domain) this.liftFed[i] += volume
        this.escaped += this.domains[domain].grid.deposit(x, y, volume, vx, vy, LANDING_BLUR, width, ax, ay)
      }
    }
  }

  poolLevel(pool: number): number {
    const cells = this.poolCells[pool]
    if (!cells.length) return this.layout.pools[pool].floor
    const surface = this.domains[this.poolDomain[pool]].grid.surface(cells)
    return Number.isFinite(surface) ? surface : this.layout.pools[pool].floor - 0.01
  }

  /** Share of a pool's cells that are wet. */
  wetShare(pool: number): number {
    const cells = this.poolCells[pool]
    if (!cells.length) return 0
    const { h } = this.domains[this.poolDomain[pool]].grid
    let wet = 0
    for (let k = 0; k < cells.length; k++) if (h[cells[k]] > 0.003) wet++
    return wet / cells.length
  }

  step(dt: number, inflow: number): void {
    this.rawFlow.fill(0)
    this.tipperPours.fill(0)
    this.wheelFed.fill(0)
    this.runSource(dt, inflow)
    for (let d = 0; d < this.domains.length; d++) this.runBasin(this.domains[d], dt)
    for (let k = 0; k < this.weirs.length; k++) this.rawFlow[this.weirs[k].edge] = this.weirFlow(this.weirs[k])
    // Spout lips: free overfall into the air.
    for (let k = 0; k < this.lips.length; k++) {
      const lip = this.lips[k]
      const volume = this.overfall(this.domains[lip.domain].grid, lip, 0, dt)
      if (volume <= 0) continue
      this.rawFlow[lip.edge] += volume / dt
      this.pourFromLip(lip, volume, dt)
    }
    // Chute intakes feed their channels.
    for (let k = 0; k < this.notches.length; k++) {
      const notch = this.notches[k], channel = this.channels[notch.channel]
      if (notch.gate >= 0) { this.runGate(notch, dt); continue }
      const volume = this.overfall(this.domains[notch.domain].grid, notch, channel.h[0], dt)
      channel.add(0, volume, this.overfallSpeed)
      this.rawFlow[notch.edge] += volume / dt
    }
    // Drains: a standpipe ring, Q = C·perimeter·H^1.5.
    this.drainRate = 0
    for (let k = 0; k < this.drains.length; k++) {
      const sink = this.drains[k], { grid } = this.domains[sink.domain]
      const level = grid.surface(sink.cells)
      if (!(level > sink.crest)) continue
      const head = level - sink.crest
      const taken = grid.withdraw(sink.cells, OVERFALL * sink.perimeter * head * Math.sqrt(head) * dt)
      this.drained += taken; this.drainRate += taken / dt
      if (sink.edge >= 0) this.rawFlow[sink.edge] += taken / dt
    }
    for (let i = 0; i < this.siphons.length; i++) this.runSiphon(i, dt)
    for (let i = 0; i < this.norias.length; i++) this.runLift(i, dt)
    for (let i = 0; i < this.tiles.length; i++) this.tiles[i].step(dt)
    this.runChannels(dt)
    for (let i = 0; i < this.scoops.length; i++) this.runScoop(i, dt)
    for (let i = 0; i < this.tippers.length; i++) this.runTipper(i, dt)
    for (let i = 0; i < this.bucketWheels.length; i++) this.runWheel(i, dt)
    this.time += dt
    this.land()
    const settle = Math.min(1, dt / 0.25)
    for (let k = 0; k < this.discharge.length; k++) this.discharge[k] += (this.rawFlow[k] - this.discharge[k]) * settle
  }

  /** The source pump: its lip pours into the first basin, unless it is brimming. */
  private runSource(dt: number, inflow: number): void {
    const { source, pools } = this.layout
    const brimming = this.poolLevel(source.pool) >= pools[source.pool].brim - 0.04
    this.sourceRate = brimming ? 0 : SOURCE_FLOW * (this.layout.design.source.flow ?? 1) * Math.max(0, Math.min(2.5, inflow))
    if (this.sourceRate <= 0) return
    const volume = this.sourceRate * dt
    this.injected += volume
    const speed = Math.cbrt(G * this.sourceRate / source.width), [dx, dy] = source.direction
    this.launch(source.lip[0], source.lip[1], source.lipZ, dx * speed, dy * speed, volume, source.round ? 0 : source.width * SHEET, -dy, dx)
  }

  /**
   * Bring a basin up to date. Quiet water allows longer steps than the
   * garden's tick: it is stepped every other tick then, and a dry basin not
   * at all.
   */
  private runBasin(domain: Domain, dt: number): void {
    const { grid } = domain
    if (!grid.flowing) { domain.behind = 0; return }
    domain.behind += dt
    const stable = grid.stableStep()
    if (domain.behind < BASIN_STEP - 1e-9 && domain.behind + dt <= stable) return
    const steps = Math.max(1, Math.ceil(domain.behind / stable - 1e-9)), part = domain.behind / steps
    for (let n = 0; n < steps; n++) grid.step(part)
    domain.behind = 0
    if (grid.highest <= domain.top) return
    // Anything over the rim is lost from the garden.
    for (let c = 0; c < grid.count; c++) {
      const over = grid.bed[c] + grid.h[c] - domain.top
      if (over > 0 && !grid.solid[c]) { grid.h[c] -= over; this.escaped += over * this.dx * this.dx }
    }
  }

  /** Discharge over a weir: what its crest passes to the pool below (m³/s). */
  private weirFlow(weir: Weir): number {
    const { qx, qy } = this.domains[weir.domain].grid
    let q = 0
    for (let k = 0; k < weir.facesX.length; k++) q += qx[weir.facesX[k]] * weir.signX[k]
    for (let k = 0; k < weir.facesY.length; k++) q += qy[weir.facesY[k]] * weir.signY[k]
    return q > 0 ? q * this.dx : 0
  }

  /**
   * Take what pours off the end of a spout or notch in `dt`: critical flow
   * under the head on its last cells, throttled by water standing `back`
   * deep behind it, or all that arrives once it shoots faster than that.
   * Leaves the mean speed of the sheet in `overfallSpeed`.
   */
  private overfall(grid: ShallowWaterGrid, lip: Lip | Notch, back: number, dt: number): number {
    const { cells, dir } = lip, { h, u, v, nx } = grid, area = this.dx * this.dx
    const width = lip.width / cells.length
    let volume = 0, momentum = 0
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k], head = h[c]
      if (head <= DRY) continue
      const submerged = back <= 0 ? 1 : back >= head ? 0 : Math.pow(1 - Math.pow(back / head, 1.5), 0.385)
      const arriving = (dir[0] > 0 ? u[c] : u[c + 1]) * dir[0] + (dir[1] > 0 ? v[c] : v[c + nx]) * dir[1]
      const speed = Math.max(OVERFALL * Math.sqrt(head) * submerged, arriving)
      const out = Math.min(speed * head * width * dt, head * area * 0.9)
      h[c] -= out / area
      volume += out; momentum += out * Math.max(arriving, Math.sqrt(G * head * 2 / 3))
    }
    this.overfallSpeed = volume > 0 ? momentum / volume : 0
    return volume
  }

  /**
   * A chute shut by a sluice blade: what runs under the blade shoots down the
   * channel, what spills over it falls into the bucket on the other end of
   * its rope, and what the bucket leaks drips into the channel below.
   */
  private runGate(notch: Notch, dt: number): void {
    const gate = this.gates[notch.gate], channel = this.channels[notch.channel], { h } = this.domains[notch.domain].grid
    const { cells } = notch, area = this.dx * this.dx, width = notch.width / cells.length
    let under = 0, over = 0, head = 0
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k], depth = h[c]
      head += depth / cells.length
      if (depth <= DRY) continue
      const below = gate.under(depth) * width * dt, above = gate.over(depth) * width * dt, held = depth * area * 0.9
      const share = Math.min(1, held / Math.max(1e-12, below + above))
      h[c] -= (below + above) * share / area
      under += below * share; over += above * share
    }
    channel.add(0, under, under > 0 ? Math.min(Math.sqrt(2 * G * head), under / dt / (notch.width * Math.max(0.01, Math.min(gate.lift, head) * 0.61))) : 0)
    const drip = channel.cellNear(...this.layout.gates[notch.gate].bucket)
    channel.add(drip, gate.fill(over))
    gate.step(dt, head)
    channel.add(drip, gate.leaked)
    this.rawFlow[notch.edge] += (under + over) / dt
    const near = Math.min(1, dt / 0.06), g = notch.gate * 2
    this.gateFlow[g] += (under / dt - this.gateFlow[g]) * near
    this.gateFlow[g + 1] += (over / dt - this.gateFlow[g + 1]) * near
  }

  /** Tipping vessels swing, and pour over whichever lip hangs below their water. */
  private runScoop(i: number, dt: number): void {
    const body = this.scoops[i], place = this.layout.scoops[i], [dx, dy] = place.direction
    body.step(dt)
    for (let t = 0; t < body.trays.length; t++) {
      const tray = body.trays[t]
      for (let side = 0; side < 2; side++) {
        const volume = tray.poured[side]
        if (volume <= 0) continue
        // Over the divider the water only changes trays.
        if (body.trays.length > 1 && side !== t) { body.trays[1 - t].volume += volume; continue }
        const out = side ? 1 : -1, x = tray.lips[side * 2], z = tray.lips[side * 2 + 1]
        const speed = out * Math.min(1.6, Math.max(0.15, tray.pourSpeed + out * body.speed * z))
        this.launch(place.at[0] + dx * x, place.at[1] + dy * x, place.z + z, dx * speed, dy * speed, volume, place.width * SHEET, -dy, dx, -1, 1, i)
      }
    }
  }

  /** Bell siphon: the pipe draws from under its bell; above it the standpipe overflows as a ring weir. */
  private runSiphon(i: number, dt: number): void {
    const siphon = this.layout.siphons[i], intake = this.siphonIntakes[i], pipe = this.siphons[i], { grid } = this.domains[intake.domain]
    const level = grid.surface(intake.pool), wet = level === level
    const q = pipe.step(dt, wet ? level : -1e3)
    const over = wet ? level - (this.layout.edges[siphon.edge].trigger! + 0.05) : -1
    const wanted = q * dt + (over > 0 ? OVERFALL * Math.PI * siphon.diameter * over * Math.sqrt(over) * dt : 0)
    const taken = grid.withdraw(intake.cells, wanted)
    if (taken < q * dt * 0.5 && pipe.primed) pipe.primed = false
    this.rawFlow[siphon.edge] += taken / dt
    const mouth = siphon.path[siphon.path.length - 1], wheel = this.siphonWheel[i]
    if (wheel >= 0) {
      if (taken <= 0) return
      this.wheelFed[wheel] = 1
      const fall = Math.max(0, mouth[2] - this.layout.wheels[wheel].z - this.layout.wheels[wheel].radius)
      this.spill(wheel, this.bucketWheels[wheel]!.step(dt, taken, 0.35, Math.hypot(pipe.flow / pipe.area, Math.sqrt(2 * G * fall))), 0.5)
    } else this.launch(mouth[0], mouth[1], mouth[2], 0, 0, taken)
  }

  /** Norias and screws: the motor turns them, they scoop from the sump and pour into their trough. */
  private runLift(i: number, dt: number): void {
    const lift = this.layout.lifts[i], lifter = this.norias[i], intake = this.noriaIntakes[i], { grid } = this.domains[intake.domain]
    const level = grid.surface(intake.cells), wet = level === level
    // Its floats feel the water that keeps coming, over the lulls between a tipping tube's surges.
    this.liftFeeds[i] += (this.liftFed[i] / dt - this.liftFeeds[i]) * Math.min(1, dt / FEED_MEMORY)
    const feed = this.liftFeeds[i], blow = this.liftBlows[i]
    this.liftFed[i] = 0; this.liftBlows[i] = 0
    if (!wet && blow === 0 && lifter.speed === 0 && lifter.held() === 0) return
    if (lifter instanceof ScrewLift) {
      const wanted = wet ? lifter.demand(dt, lift.hub, level) : 0
      lifter.step(dt, wanted > 0 ? grid.withdraw(intake.cells, wanted) : 0)
    } else {
      const wanted = wet ? lifter.demand(dt, lift.hub, level, this.scoop) : 0
      const taken = wanted > 0 ? grid.withdraw(intake.cells, wanted) : 0
      lifter.step(dt, this.scoop, wanted > 0 ? taken / wanted : 0, Math.min(1, feed / FEED_ENGAGES), 0.7 + 0.3 * Math.min(1.5, feed / SOURCE_FLOW), blow)
    }
    this.channels[intake.trough].add(intake.pourCell, lifter.poured)
    this.rawFlow[lift.edge] += lifter.poured / dt
    this.liftRates[i] += (lifter.poured / dt - this.liftRates[i]) * Math.min(1, dt / 0.4)
  }

  /** Channels run, and pour off their ends. */
  private runChannels(dt: number): void {
    for (let i = 0; i < this.channels.length; i++) {
      const channel = this.channels[i]
      channel.step(dt)
      if (channel.outflow <= 0) continue
      const n = channel.n - 1, [ex, ey] = channel.exit
      this.launch(channel.px[n] + ex * channel.ds / 2, channel.py[n] + ey * channel.ds / 2, channel.bed[n] + channel.h[n] * 0.7,
        ex * channel.exitSpeed, ey * channel.exitSpeed, channel.outflow, channel.width * SHEET, -ey, ex)
    }
  }

  /** Tipping tubes pour from their mouths when they swing down. */
  private runTipper(i: number, dt: number): void {
    const tube = this.tippers[i], tipper = this.layout.tippers[i], [dx, dy] = tipper.direction
    tube.step(dt, 0)
    if (tube.poured <= 0) return
    const [x, y, z] = tipperPoint(tipper, -TIPPER_ARM, tube.angle, -TIPPER_RADIUS * 0.5)
    this.launch(x, y, z, -dx * 0.3, -dy * 0.3, tube.poured, TIPPER_RADIUS, -dy, dx)
    this.tipperPours[i] = tube.poured / dt
  }

  private runWheel(i: number, dt: number): void {
    const place = this.layout.wheels[i], paddle = this.paddleWheels[i], wheel = this.bucketWheels[i]
    if (paddle) {
      // Undershot wheels are dragged by the sheet over their weir.
      const { domain, cells } = this.paddleCells[i]
      if (domain < 0 || !cells.length) return
      const { grid } = this.domains[domain], [dx, dy] = place.direction
      const level = grid.surface(cells)
      let flow = 0
      for (let k = 0; k < cells.length; k++) flow += grid.velocityX(cells[k]) * dx + grid.velocityY(cells[k]) * dy
      const force = paddle.step(dt, flow / cells.length, level === level ? level - (place.z - place.radius) : 0)
      if (force !== 0) grid.push(cells, dx, dy, force * dt)
    } else if (wheel && !this.wheelFed[i]) {
      // Overshot wheels with no jet this tick still turn and empty their buckets.
      wheel.step(dt, 0, 0, 0)
      this.spill(i, 0, 0)
    }
  }

  /** Emptying buckets turn over on the downstream side, low on the wheel. */
  private spill(i: number, missed: number, speed: number): void {
    const place = this.layout.wheels[i], { spilled, count } = this.bucketWheels[i]!, [dx, dy] = place.direction
    let volume = missed
    for (let k = 0; k < count; k++) volume += spilled[k]
    this.launch(place.center[0] + dx * place.radius * 0.6, place.center[1] + dy * place.radius * 0.6, place.z, dx * speed, dy * speed,
      volume, place.width * SHEET, place.axis[0], place.axis[1])
  }

  /** Water leaving a spout lip meets its tipping tube or wheel, or falls free. */
  private pourFromLip(lip: Lip, volume: number, dt: number): void {
    const speed = this.overfallSpeed, [dx, dy] = lip.dir
    const [x, y] = lip.at, z = lip.z + Math.cbrt((volume / dt / (OVERFALL * lip.width)) ** 2) * 0.7
    const vx = dx * speed, vy = dy * speed
    if (this.layout.edges[lip.edge].chain) {
      // Down the rain chain: cup to cup, slowed to a trickle's pace.
      this.launch(x, y, z, 0, 0, volume, 0, 1, 0, lip.domain, 2.2)
      return
    }
    if (lip.wheel >= 0) {
      this.wheelFed[lip.wheel] = 1
      // The sheet strikes the rim near the top, on the downstream side.
      const fall = Math.sqrt(2 * SPOUT_WHEEL_DROP / G)
      this.spill(lip.wheel, this.bucketWheels[lip.wheel]!.step(dt, volume, 0.35, Math.hypot(speed, G * fall)), 0.4)
      return
    }
    if (lip.tipper >= 0) {
      const tube = this.tippers[lip.tipper]
      const caught = volume * tube.catchShare(lip.width) * mouthShare(this.layout.tippers[lip.tipper], tube.angle, lip.at, z, z - lip.z, speed)
      if (caught > 0) tube.volume += caught
      volume -= caught
    }
    this.launch(x, y, z, vx, vy, volume, lip.width * SHEET, -dy, dx, lip.domain)
  }

  stored(): number {
    let sum = 0
    for (const domain of this.domains) sum += domain.grid.volume()
    for (const channel of this.channels) sum += channel.volume()
    for (let k = 0; k < this.parcelCount; k++) sum += this.parcels[k * PARCEL + 6]
    for (const tube of this.tippers) sum += tube.volume
    for (const scoop of this.scoops) sum += scoop.held()
    for (const gate of this.gates) sum += gate.volume
    for (const wheel of this.bucketWheels) if (wheel) sum += wheel.held()
    for (const noria of this.norias) sum += noria.held()
    return sum
  }

  reset(): void {
    for (const domain of this.domains) { domain.grid.reset(); domain.behind = 0 }
    for (const channel of this.channels) channel.reset()
    for (const tube of this.tippers) tube.reset()
    for (const scoop of this.scoops) scoop.reset()
    for (const gate of this.gates) gate.reset()
    for (const row of this.tiles) row.reset()
    for (const wheel of this.bucketWheels) wheel?.reset()
    for (const wheel of this.paddleWheels) wheel?.reset()
    for (const noria of this.norias) noria.reset()
    for (const pipe of this.siphons) pipe.reset()
    this.parcelCount = 0
    this.discharge.fill(0); this.rawFlow.fill(0); this.liftRates.fill(0); this.liftFeeds.fill(0); this.liftFed.fill(0); this.liftBlows.fill(0); this.tipperPours.fill(0); this.gateFlow.fill(0);
    this.time = 0; this.injected = 0; this.drained = 0; this.escaped = 0; this.sourceRate = 0; this.drainRate = 0
  }
}
