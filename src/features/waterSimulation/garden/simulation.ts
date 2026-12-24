import type { BasinSnapshot } from '../freeSurface/basinSimulation'
import type { FluidLayout } from '../freeSurface/types'
import type { Edge, GardenLayout } from './layout'
import { gardenField, FAR, type GardenField } from './flowField'
import { FloaterWorld, type FloaterKind, type Rapier } from './physics/floaters'
import { buildGardenSolids } from './geometry'
import { gardenTerrain } from './landscape'
import { PhysicsWorld, SOURCE_FLOW, TICK, NORIA_POTS } from './physics/world'
import { DRY } from './physics/shallowWater'
import { ScrewLift } from './physics/machines'
import { NO_WATER, SURFACE_REACH, surfacePlan, type SurfaceGrid, type SurfacePlan } from './physics/surface'

/** Rectangular weir coefficient, Q = C·w·h^1.5 (SI), for reference and rendering. */
export const WEIR_COEFFICIENT = 1.705
/** Supply at 1× inflow, m³/s. */
export const GARDEN_SOURCE_FLOW = SOURCE_FLOW
/** Samples of the flow along each channel, for rendering. */
export const PROFILE_SAMPLES = 48

/** Edges whose water spends time in transit: chutes and norias. */
export function transportEdges(layout: GardenLayout): Edge[] {
  return layout.edges.filter(edge => (edge.delay ?? 0) > 0)
}

export interface GardenState {
  readonly time: number
  /** Mean water surface of each pool (absolute z). */
  readonly levels: Float32Array
  /** Discharge of each edge, from `a` towards `b` (m³/s). */
  readonly discharge: Float32Array
  /** Water passing through each pool (m³/s): the larger of in- and outflow. */
  readonly throughflow: Float32Array
  /** Wetting front: entry distance (m) reached so far; FAR once the bed is wet, -1 when dry. */
  readonly fronts: Float32Array
  readonly sourceRate: number
  /** Per tipper: tilt (rad), load as a share of its tipping volume, and pour rate (m³/s). */
  readonly tipperAngles: Float32Array
  readonly tipperLoads: Float32Array
  readonly tipperPours: Float32Array
  /** Per transport edge (see `transportEdges`): flow (m³/s) sampled along its channel, intake first. */
  readonly channelFlow: Float32Array
  /** Per noria: flow it lifts (m³/s). */
  readonly liftLoads: Float32Array
  /** Per siphon: 1 while primed and running. */
  readonly siphonPrimed: Float32Array
  /** Per wheel: its rotation (rad), as the renderer turns it. */
  readonly wheelAngles: Float32Array
  /** Per noria: wheel rotation (rad) and, per pot, how full it is (0–1). */
  readonly noriaAngles: Float32Array
  readonly noriaPots: Float32Array
  /**
   * The simulated water as a plan texture over the garden field: RGBA per
   * texel = surface height (absolute), depth, and velocity (x, y). Texels
   * without water (depth 0) carry their neighbours' surface and velocity, so
   * both run on under walls and over dry edges.
   */
  readonly surface: Float32Array
  /** The beds the water runs over, absolute height per texel (static). */
  readonly bed: Float32Array
  /** Texel grid: world x0, y0, texel size, width, height. */
  readonly surfaceGrid: SurfaceGrid
  /** Floating bodies (Rapier): x, y, z, qx, qy, qz, qw, kind per body. */
  readonly floaters: Float32Array
  /** Per sluice gate: opening under the blade (m), load of its bucket (0–1), flow under and flow over the blade (m³/s). */
  readonly gates: Float32Array
  /** Lean of every domino (rad, downstream), run after run. */
  readonly tiles: Float32Array
  /** Per tipping vessel: swing (rad) and the water in its first and second tray (m³). */
  readonly scoops: Float32Array
}

/** Numbers per gate and per tipping vessel in the state. */
export const GATE_STATE = 4
export const SCOOP_STATE = 3

export { NO_WATER, type SurfaceGrid } from './physics/surface'

/** Floating bodies step at 60 Hz, every other hydraulic tick. */
const FLOATER_TICK = 1 / 60
const NO_FLOATERS = new Float32Array(0)

export interface GardenSnapshot extends BasinSnapshot {
  readonly garden: GardenState
}

/**
 * The water garden driven by its physics engine (see physics/world.ts):
 * shallow-water flow in every basin, open-channel flow in the chutes and
 * troughs, free jets, and machinery moved by the water's weight and push.
 */
export class GardenSimulation {
  readonly world: PhysicsWorld
  private readonly field: GardenField
  private readonly levels: Float32Array
  private readonly discharge: Float32Array
  private readonly throughflow: Float32Array
  private readonly fronts: Float32Array
  private readonly tipperAngles: Float32Array
  private readonly tipperLoads: Float32Array
  private readonly tipperPours: Float32Array
  private readonly channelFlow: Float32Array
  private readonly liftLoads: Float32Array
  private readonly siphonPrimed: Float32Array
  private readonly wheelAngles: Float32Array
  private readonly noriaAngles: Float32Array
  private readonly noriaPots: Float32Array
  private readonly inflowSum: Float64Array
  private readonly outflowSum: Float64Array
  private readonly depth: Float32Array
  private readonly velocity: Float32Array
  private readonly connections: Uint8Array
  private readonly totalArea: number
  private readonly surface: Float32Array
  private readonly bed: Float32Array
  private readonly plan: SurfacePlan
  /** Per texel: passes from the water it carries (0: wet, 255: none), and the ones still without. */
  private readonly reached: Uint8Array
  private readonly dry: Int32Array
  private accumulator = 0
  /** Rigid bodies riding the water (Rapier), once enabled. */
  private floaterWorld: FloaterWorld | null = null
  private floaterClock = 0
  private readonly gates: Float32Array
  private readonly tiles: Float32Array
  private readonly scoops: Float32Array
  private readonly deviceTipper: Float32Array
  private readonly deviceWheel: Float32Array

  constructor(readonly layout: GardenLayout, private readonly grid: Pick<FluidLayout, 'rows' | 'cols' | 'activeCellCount'>, cell?: number) {
    this.world = new PhysicsWorld(layout, cell)
    this.field = gardenField(layout)
    const pools = layout.pools.length
    this.levels = new Float32Array(pools)
    this.discharge = new Float32Array(layout.edges.length)
    this.throughflow = new Float32Array(pools)
    this.fronts = new Float32Array(pools)
    this.inflowSum = new Float64Array(pools)
    this.outflowSum = new Float64Array(pools)
    this.tipperAngles = new Float32Array(layout.tippers.length)
    this.tipperLoads = new Float32Array(layout.tippers.length)
    this.tipperPours = new Float32Array(layout.tippers.length)
    this.channelFlow = new Float32Array(this.world.channels.length * PROFILE_SAMPLES)
    this.liftLoads = new Float32Array(layout.lifts.length)
    this.siphonPrimed = new Float32Array(layout.siphons.length)
    this.wheelAngles = new Float32Array(layout.wheels.length)
    this.deviceTipper = new Float32Array(layout.tippers.length)
    this.deviceWheel = new Float32Array(layout.wheels.length)
    this.noriaAngles = new Float32Array(layout.lifts.length)
    this.noriaPots = new Float32Array(layout.lifts.length * NORIA_POTS)
    this.gates = new Float32Array(layout.gates.length * GATE_STATE)
    this.tiles = new Float32Array(layout.tiles.reduce((sum, run) => sum + run.at.length, 0))
    this.scoops = new Float32Array(layout.scoops.length * SCOOP_STATE)
    const cells = grid.rows * grid.cols
    this.depth = new Float32Array(cells)
    this.velocity = new Float32Array(cells * 2)
    this.connections = new Uint8Array(cells).fill(255)
    this.totalArea = layout.pools.reduce((sum, pool) => sum + pool.area, 0)
    // Plan texture aligned with the physics grids (they share the field's origin).
    const plan = this.plan = surfacePlan(layout, this.world)
    const texels = plan.grid.width * plan.grid.height
    this.surface = new Float32Array(texels * 4)
    for (let t = 0; t < texels; t++) this.surface[t * 4] = NO_WATER
    this.reached = new Uint8Array(texels).fill(255)
    this.dry = new Int32Array(plan.shore.length)
    this.bed = plan.bed
    this.fillSurface()
  }

  /** Write the simulated water into the plan texture. */
  private fillSurface(): void {
    const { surface, plan, reached, world } = this
    const { open, shore, texelDomain, texelCell } = plan, { width } = plan.grid
    for (let k = 0; k < open.length; k++) {
      const t = open[k], o = t * 4, { grid } = world.domains[texelDomain[t]], c = texelCell[t], h = grid.h[c]
      if (h > DRY * 10) {
        surface[o] = grid.bed[c] + h; surface[o + 1] = h; surface[o + 2] = grid.velocityX(c); surface[o + 3] = grid.velocityY(c)
        reached[t] = 0
      } else { surface[o] = NO_WATER; surface[o + 1] = 0; reached[t] = 255 }
    }
    // Carry the surface and its current on under walls and over dry edges,
    // one texel a pass, so the water mesh meets its banks without dipping.
    let left = 0
    for (let k = 0; k < shore.length; k++) if (texelDomain[shore[k]] < 0 || reached[shore[k]] > 0) this.dry[left++] = shore[k]
    for (let k = 0; k < left; k++) { const t = this.dry[k], o = t * 4; reached[t] = 255; surface[o] = NO_WATER; surface[o + 2] = 0; surface[o + 3] = 0 }
    for (let pass = 1; pass <= Math.round(SURFACE_REACH / plan.grid.cell); pass++) {
      let still = 0
      for (let k = 0; k < left; k++) {
        const t = this.dry[k]
        let from = -1, best = NO_WATER
        if (reached[t - 1] < pass && surface[(t - 1) * 4] > best) { from = t - 1; best = surface[from * 4] }
        if (reached[t + 1] < pass && surface[(t + 1) * 4] > best) { from = t + 1; best = surface[from * 4] }
        if (reached[t - width] < pass && surface[(t - width) * 4] > best) { from = t - width; best = surface[from * 4] }
        if (reached[t + width] < pass && surface[(t + width) * 4] > best) { from = t + width; best = surface[from * 4] }
        if (from < 0) { this.dry[still++] = t; continue }
        const o = t * 4
        reached[t] = pass
        surface[o] = best - 1e-4; surface[o + 2] = surface[from * 4 + 2]; surface[o + 3] = surface[from * 4 + 3]
      }
      left = still
    }
  }

  /** Mean surface of a pool's wet water (absolute z). */
  level(pool: number): number { return this.world.poolLevel(pool) }

  /** The walls are sculpted, not simulated: their height never limits water. */
  setWallHeight(_multiplier: number): void {}

  advance(seconds: number, inflow: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) return
    const requested = Number.isFinite(inflow) ? Math.max(0, Math.min(2.5, inflow)) : 0
    this.accumulator += Math.min(0.5, seconds)
    while (this.accumulator + 1e-10 >= TICK) {
      this.world.step(TICK, requested)
      this.accumulator = Math.max(0, this.accumulator - TICK)
      if (this.floaterWorld && (this.floaterClock += TICK) >= FLOATER_TICK - 1e-9) {
        this.floaterClock -= FLOATER_TICK
        this.floaterWorld.step(FLOATER_TICK, this.world)
      }
    }
  }

  /** Let rigid bodies ride this garden's water (Rapier must be loaded). */
  enableFloaters(rapier: Rapier): void {
    if (this.floaterWorld) return
    const terrain = gardenTerrain(this.layout), solids = buildGardenSolids(this.layout, terrain.height)
    this.floaterWorld = new FloaterWorld(rapier, this.layout, [solids.walls, solids.beds, solids.trim], terrain, () => this.floaterStart())
    for (const geometry of Object.values(solids)) geometry?.dispose()
  }

  get floatersEnabled(): boolean { return this.floaterWorld !== null }

  dropFloater(kind: FloaterKind): void { this.floaterWorld?.drop(kind) }

  /** Above the first pool, just under the source, or where a sluice shuts that pool, over the seesaw. */
  private floaterStart(): [number, number, number] {
    const { source, pools, scoops } = this.layout, jitter = () => (Math.random() - 0.5) * 0.3
    const seesaw = scoops.find(scoop => scoop.kind === 'seesaw')
    if (seesaw) {
      const [dx, dy] = seesaw.direction, along = (Math.random() < 0.5 ? -1 : 1) * 0.3 * seesaw.size, across = jitter()
      return [seesaw.at[0] + dx * along - dy * across, seesaw.at[1] + dy * along + dx * across, seesaw.z + seesaw.size * 0.4 + 0.35]
    }
    const level = this.world.poolLevel(source.pool), { floor } = pools[source.pool]
    return [source.landing[0] + jitter(), source.landing[1] + jitter(), Math.max(Number.isFinite(level) ? level : floor, floor) + 0.35]
  }

  reset(): void {
    this.world.reset()
    this.accumulator = 0
    this.floaterWorld?.clear()
  }

  dispose(): void {
    this.floaterWorld?.dispose()
    this.floaterWorld = null
  }

  snapshot(): GardenSnapshot {
    const { layout, world } = this
    const { edges } = layout
    this.inflowSum.fill(0); this.outflowSum.fill(0)
    this.inflowSum[layout.source.pool] += world.sourceRate
    for (let k = 0; k < edges.length; k++) {
      const q = world.discharge[k], edge = edges[k]
      this.discharge[k] = q
      this.outflowSum[edge.a] += q
      if (edge.b >= 0) this.inflowSum[edge.b] += q
    }
    let stored = 0, wetArea = 0
    for (let i = 0; i < layout.pools.length; i++) {
      const share = world.wetShare(i)
      this.levels[i] = world.poolLevel(i)
      if (share <= 0) this.fronts[i] = -1
      else if (share >= 0.97) this.fronts[i] = FAR
      else {
        const order = this.field.wettingOrder[i]
        this.fronts[i] = order.length ? order[Math.min(order.length - 1, Math.floor(share * order.length))] : FAR
      }
      wetArea += layout.pools[i].area * share
      this.throughflow[i] = Math.max(this.inflowSum[i], this.outflowSum[i])
    }
    world.channels.forEach((channel, c) => {
      for (let s = 0; s < PROFILE_SAMPLES; s++) {
        const k = Math.round(s / (PROFILE_SAMPLES - 1) * (channel.n - 1))
        this.channelFlow[c * PROFILE_SAMPLES + s] = channel.h[k] > DRY ? Math.max(channel.discharge(k), channel.discharge(k + 1), channel.h[k] * channel.width * 0.3) : 0
      }
    })
    world.tippers.forEach((tube, i) => {
      this.tipperAngles[i] = tube.angle
      this.tipperLoads[i] = Math.min(1, tube.volume / tube.tipVolume)
      this.tipperPours[i] = world.tipperPours[i]
    })
    layout.wheels.forEach((wheel, i) => {
      const bucket = world.bucketWheels[i], paddle = world.paddleWheels[i]
      // Overshot wheels turn forward, undershot ones backward about their axle.
      this.wheelAngles[i] = bucket ? bucket.angle : -(paddle?.angle ?? 0)
    })
    world.norias.forEach((lifter, i) => {
      this.liftLoads[i] = world.liftRates[i]
      if (lifter instanceof ScrewLift) {
        // Screws turn forwards; each slot is a pocket along the flights.
        this.noriaAngles[i] = lifter.angle
        for (let k = 0; k < NORIA_POTS; k++) this.noriaPots[i * NORIA_POTS + k] = k < lifter.count ? lifter.fill(k) : 0
      } else {
        this.noriaAngles[i] = -lifter.angle
        for (let k = 0; k < NORIA_POTS; k++) this.noriaPots[i * NORIA_POTS + k] = lifter.pots[k] / lifter.capacity
      }
    })
    world.siphons.forEach((pipe, i) => { this.siphonPrimed[i] = pipe.primed ? 1 : 0 })
    world.gates.forEach((gate, i) => {
      this.gates.set([gate.lift, gate.volume / gate.capacity, world.gateFlow[i * 2], world.gateFlow[i * 2 + 1]], i * GATE_STATE)
    })
    layout.tiles.forEach((run, i) => this.tiles.set(world.tiles[i].angles, run.first))
    world.scoops.forEach(({ angle, trays }, i) => {
      this.scoops.set([angle, trays[0].volume, trays[1]?.volume ?? 0], i * SCOOP_STATE)
    })
    stored = world.stored()
    this.fillSurface()
    let maxVelocity = 0
    for (const domain of world.domains) maxVelocity = Math.max(maxVelocity, domain.grid.speed)
    const saturated = world.poolLevel(layout.source.pool) >= layout.pools[layout.source.pool].brim - 0.05
    return {
      rows: this.grid.rows, cols: this.grid.cols, depth: this.depth, velocity: this.velocity, connections: this.connections,
      initialStoredVolume: 0, sourceRate: world.sourceRate,
      garden: {
        time: world.time, levels: this.levels, discharge: this.discharge, throughflow: this.throughflow, fronts: this.fronts, sourceRate: world.sourceRate,
        tipperAngles: this.tipperAngles, tipperLoads: this.tipperLoads, tipperPours: this.tipperPours,
        channelFlow: this.channelFlow, liftLoads: this.liftLoads, siphonPrimed: this.siphonPrimed,
        wheelAngles: this.wheelAngles, noriaAngles: this.noriaAngles, noriaPots: this.noriaPots,
        surface: this.surface, bed: this.bed, surfaceGrid: this.plan.grid,
        gates: this.gates, tiles: this.tiles, scoops: this.scoops,
        floaters: this.floaterWorld ? this.floaterWorld.snapshot() : NO_FLOATERS,
      },
      diagnostics: {
        time: world.time, count: 0, injected: world.injected, discharged: world.drained, escaped: world.escaped, stored,
        massError: Math.abs(world.injected - world.drained - world.escaped - stored),
        maxVelocity, wetCells: Math.round(this.grid.activeCellCount * wetArea / this.totalArea),
        reachedExit: world.drained > 1e-8 || world.drainRate > 1e-8, outletRate: world.drainRate, saturated,
      },
    }
  }
}
