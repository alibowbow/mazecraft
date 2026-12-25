import * as THREE from 'three'
import type { CompiledVessel, GardenLayout } from './layout'
import {
  boundsOf, offset, polygon, rasterize, regionArea, regionContains, regions, strokes, union, type Bounds, type Region, type Ring, type Shape2, type Vec2,
} from './polygon'
import { writeHeight } from './materials'
import { boulderGeometry, createStoneMaterial } from './plants'
import { TIPPER_ARM, TIPPER_RADIUS, tipperLowest } from './mechanics'

/**
 * The island a garden stands on. `gardenTerrain` is pure arithmetic: a lawn at
 * z = 0 that climbs to the raised basins and stays under everything the water
 * or the machinery uses. `GardenLandscape` turns it into meshes: turf, a slab
 * of soil and stone, stepping stones, grass, and the studio floor below.
 */

/** Height of the slab: the studio floor lies this far under the lawn. */
export const ISLAND_THICKNESS = 0.72
/** Grid spacing of the terrain (m). */
const CELL = 0.12
/** Distances are only measured this far; beyond it nothing depends on them. */
const REACH = 3.6
const FAR = 9
/** Hard clearance of the ground under a rim's top, and under channels and machines. */
export const RIM_CLEARANCE = 0.24
export const CHANNEL_CLEARANCE = 0.16
/** The channels' ceramic below their beds (see geometry.ts). */
const CHANNEL_UNDERSIDE = 0.07
/** How steeply ground may rise away from something it has to stay under. */
const BANK = 1.25
/** The lawn is exactly level this close to the island's edge. */
const LEVEL_EDGE = 0.2

export interface TerrainGrid { x0: number; y0: number; cell: number; width: number; height: number }

export interface Terrain {
  /** Edge of the lawn, counter-clockwise, evenly spaced points. */
  island: Ring
  thickness: number
  bounds: Bounds
  /** Heights are given at x0 + i·cell, y0 + j·cell. */
  grid: TerrainGrid
  heights: Float32Array
  /** Distance to the nearest basin or pier (negative inside its footprint), up to FAR. */
  ceramic: Float32Array
  /** Distance inwards from the island's edge (negative outside), up to FAR. */
  inland: Float32Array
  /** As `ceramic`, but counting low channels overhead: room for planting. */
  open: Float32Array
  /** Ground height; 0 on the open lawn and beyond the island. */
  height(x: number, y: number): number
  /** `ceramic` and `inland` between the grid points. */
  ceramicAt(at: Vec2): number
  inlandAt(at: Vec2): number
  normal(x: number, y: number): [number, number, number]
  /** Nearest spot clear of basins and channels by `room`, inside the island. */
  settle(at: Vec2, room: number): Vec2
}

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x))
const ease = (x: number) => { const t = clamp(x, 0, 1); return t * t * (3 - 2 * t) }
const smoothstep = (a: number, b: number, x: number) => ease((x - a) / (b - a))

function hash2(i: number, j: number): number {
  let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth value noise, 0–1. */
export function noise2(x: number, y: number): number {
  const i = Math.floor(x), j = Math.floor(y), u = ease(x - i), v = ease(y - j)
  const a = hash2(i, j), b = hash2(i + 1, j), c = hash2(i, j + 1), d = hash2(i + 1, j + 1)
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v
}

/** Smooth maximum of two heights that never lifts bare ground (min ≤ 0). */
function blendMax(a: number, b: number): number {
  const k = Math.min(0.5, Math.max(0, Math.min(a, b)))
  if (k <= 0) return Math.max(a, b)
  const near = Math.max(0, k - Math.abs(a - b)) / k
  return Math.max(a, b) + near * near * k * 0.25
}

// ---------------------------------------------------------------------------
// Outline of the island

/** Evenly spaced points around a closed ring. */
function resampleRing(ring: readonly Vec2[], step: number): Ring {
  const lengths = [0]
  for (let i = 1; i <= ring.length; i++) {
    const a = ring[i - 1], b = ring[i % ring.length]
    lengths.push(lengths[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]))
  }
  const total = lengths[ring.length], count = Math.max(12, Math.round(total / step))
  const result: Ring = []
  let k = 1
  for (let n = 0; n < count; n++) {
    const s = n / count * total
    while (lengths[k] < s) k++
    const a = ring[k - 1], b = ring[k % ring.length], span = lengths[k] - lengths[k - 1] || 1, t = (s - lengths[k - 1]) / span
    result.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
  }
  return result
}

/** Gaussian smoothing along a closed ring: no corner, no wobble survives. */
function smoothRing(ring: readonly Vec2[], step: number, sigma: number): Ring {
  const points = resampleRing(ring, step), n = points.length
  const reach = Math.min(Math.floor((n - 1) / 2), Math.ceil(sigma * 2.6 / step))
  const weights = Array.from({ length: reach + 1 }, (_, k) => Math.exp(-0.5 * (k * step / sigma) ** 2))
  const total = weights[0] + 2 * weights.slice(1).reduce((sum, w) => sum + w, 0)
  return points.map((_, i) => {
    let x = points[i][0] * weights[0], y = points[i][1] * weights[0]
    for (let k = 1; k <= reach; k++) {
      const a = points[(i + k) % n], b = points[(i - k + n) % n]
      x += (a[0] + b[0]) * weights[k]; y += (a[1] + b[1]) * weights[k]
    }
    return [x / total, y / total] as Vec2
  })
}

const largest = (shape: Shape2): Ring => regions(shape).reduce((best, region) => regionArea(region) > regionArea(best) ? region : best).outer

function disc([x, y]: Vec2, radius: number): Shape2 {
  return polygon(Array.from({ length: 28 }, (_, i) => [x + Math.cos(i / 14 * Math.PI) * radius, y + Math.sin(i / 14 * Math.PI) * radius] as Vec2))
}

/** Coarse plan of a channel or pipe; vertical runs collapse to a point. */
function planPath(path: readonly (readonly [number, number, number])[]): Vec2[] {
  const result: Vec2[] = []
  path.forEach(([x, y], i) => {
    const last = result[result.length - 1]
    if (!last || Math.hypot(x - last[0], y - last[1]) > (i === path.length - 1 ? 1e-3 : 0.25)) result.push([x, y])
  })
  return result
}

/** How high the hill stands at a basin's wall: under its rim, and no spire around a slender tower. */
function hillTop(vessel: CompiledVessel): number {
  const area = vessel.footprint.reduce((sum, region) => sum + regionArea(region), 0)
  return Math.min(vessel.top - 0.4, 0.45 + 1.25 * Math.sqrt(area / Math.PI))
}

/** Everything that must stand on the island, grown by a margin. */
function stands(layout: GardenLayout, margin: number, slope: number): Shape2[] {
  const parts: Shape2[] = []
  for (const vessel of layout.vessels) {
    // Tall basins need more ground for their hillside.
    const room = margin + (slope > 0 ? Math.min(1.5, 0.5 * Math.max(0, hillTop(vessel))) * Math.min(1, margin) : 0)
    // Coarse outlines will do under so wide a margin, and offset far faster.
    for (const region of vessel.footprint) parts.push(offset(polygon(region.outer.length > 40 ? resampleRing(region.outer, 0.3) : region.outer), room))
  }
  for (const edge of layout.edges) if (edge.path) {
    const points = planPath(edge.path)
    if (points.length > 1) parts.push(strokes([{ points }], margin * 0.6 + 0.35))
  }
  parts.push(disc(layout.source.tower, margin + 0.42))
  for (const lift of layout.lifts) {
    const reach = lift.kind === 'screw' ? (lift.length ?? 4) * Math.cos(lift.incline ?? 0.5) + 0.3 : lift.radius
    const l = Math.hypot(...lift.direction) || 1, [dx, dy] = [lift.direction[0] / l, lift.direction[1] / l]
    const back = lift.kind === 'screw' ? 0 : -reach
    parts.push(strokes([{ points: [[lift.center[0] + dx * back, lift.center[1] + dy * back], [lift.center[0] + dx * reach, lift.center[1] + dy * reach]] }], lift.width / 2 + margin * 0.6))
  }
  return parts
}

function islandOutline(layout: GardenLayout, slope: number): Ring {
  const authored = layout.design.landscape?.island
  // Whatever the outline, every basin keeps a strip of ground around it.
  const least = stands(layout, 0.45, 0)
  if (authored) return smoothRing(largest(union(polygon(smoothRing(authored, 0.12, 0.35)), ...least)), 0.12, 0.18)
  const parts = stands(layout, 1.2, slope)
  for (const plant of layout.design.plants) if (plant.kind !== 'lotus') parts.push(disc(plant.at, 0.5 + 0.35 * plant.scale))
  // Room for the stepping stones, with what the smoothing below takes back.
  for (const points of layout.design.landscape?.paths ?? []) parts.push(strokes([{ points }], 1))
  const raw = union(...parts)
  // Fill the bays, then shave off anything thin: one simple, soft shape.
  const coarse = polygon(...regions(raw).map(region => resampleRing(region.outer, 0.35)))
  let shape = coarse
  for (const fill of [3, 5, 8, 14]) {
    shape = offset(offset(coarse, fill), -fill)
    if (regions(shape).length === 1) break
  }
  shape = offset(offset(polygon(resampleRing(largest(shape), 0.35)), -1.4), 1.4)
  const soft = smoothRing(largest(union(shape, ...least)), 0.2, 1.0)
  const kept = offset(offset(union(polygon(soft), ...stands(layout, 0.8, 0)), 2.2), -2.2)
  return smoothRing(largest(kept), 0.12, 0.5)
}

// ---------------------------------------------------------------------------
// Terrain

function visitBand(grid: TerrainGrid, a: Vec2, b: Vec2, reach: number, visit: (index: number, distance: number, along: number) => void): void {
  const { x0, y0, cell, width, height } = grid
  const i0 = Math.max(0, Math.ceil((Math.min(a[0], b[0]) - reach - x0) / cell)), i1 = Math.min(width - 1, Math.floor((Math.max(a[0], b[0]) + reach - x0) / cell))
  const j0 = Math.max(0, Math.ceil((Math.min(a[1], b[1]) - reach - y0) / cell)), j1 = Math.min(height - 1, Math.floor((Math.max(a[1], b[1]) + reach - y0) / cell))
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1, r2 = reach * reach
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const px = x0 + i * cell - a[0], py = y0 + j * cell - a[1]
    const t = clamp((px * dx + py * dy) / l2, 0, 1), ex = px - dx * t, ey = py - dy * t, d2 = ex * ex + ey * ey
    if (d2 <= r2) visit(j * width + i, Math.sqrt(d2), t)
  }
}

/** Signed distance to the outline of some rings: negative inside, clamped to ±FAR. */
function signedDistance(grid: TerrainGrid, shapes: readonly Region[], reach: number): Float32Array {
  const field = new Float32Array(grid.width * grid.height).fill(FAR)
  for (const region of shapes) for (const ring of [region.outer, ...region.holes]) {
    const points = ring.length > 60 ? resampleRing(ring, 0.16) : ring
    for (let i = 0, k = points.length - 1; i < points.length; k = i++) visitBand(grid, points[k], points[i], reach, (c, d) => { if (d < field[c]) field[c] = d })
  }
  const centred = { ...grid, x0: grid.x0 - grid.cell / 2, y0: grid.y0 - grid.cell / 2 }
  const inside = new Uint8Array(field.length)
  for (const region of shapes) rasterize(region, centred, c => { inside[c] = 1 })
  for (let c = 0; c < field.length; c++) if (inside[c]) field[c] = -field[c]
  return field
}

/** Binomial blur, 3 × 3. */
function blur(values: Float32Array, { width, height }: TerrainGrid): Float32Array {
  const across = values.slice(), result = values.slice()
  for (let j = 0; j < height; j++) for (let i = 1; i < width - 1; i++) { const c = j * width + i; across[c] = (values[c - 1] + 2 * values[c] + values[c + 1]) / 4 }
  for (let j = 1; j < height - 1; j++) for (let i = 0; i < width; i++) { const c = j * width + i; result[c] = (across[c - width] + 2 * across[c] + across[c + width]) / 4 }
  return result
}

/**
 * Highest the ground may stand at each grid point: under every rim, channel,
 * spout, pipe and machine, rising away from them no steeper than a bank.
 */
function ceilings(layout: GardenLayout, grid: TerrainGrid, vessels: readonly Float32Array[]): Float32Array {
  const limit = new Float32Array(grid.width * grid.height).fill(99)
  const strip = (a: readonly [number, number, number], b: readonly [number, number, number], half: number, below: number) => {
    const low = Math.min(a[2], b[2]), steep = Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-3
    visitBand(grid, [a[0], a[1]], [b[0], b[1]], half + 2.6, (c, d, t) => {
      const z = (steep ? low : a[2] + (b[2] - a[2]) * t) - below + BANK * Math.max(0, d - half)
      if (z < limit[c]) limit[c] = z
    })
  }
  layout.vessels.forEach((vessel, v) => {
    const field = vessels[v], top = vessel.top - RIM_CLEARANCE - 0.06
    for (let c = 0; c < field.length; c++) if (field[c] < FAR) limit[c] = Math.min(limit[c], top + BANK * Math.max(0, field[c] - 0.12))
  })
  // Margins include half a grid cell of bank, so the interpolated ground
  // between the points keeps its clearance too.
  const under = CHANNEL_CLEARANCE + BANK * CELL * 0.7
  for (const edge of layout.edges) {
    if (edge.path) {
      const siphon = edge.kind === 'siphon', path = edge.path
      const half = (siphon ? layout.siphons[edge.siphon!].diameter * 0.35 : (edge.kind === 'lift' ? layout.lifts[edge.lift!].width * 0.9 : edge.width) / 2 + 0.06) + 0.1
      for (let i = 1; i < path.length; i++) strip(path[i - 1], path[i], half, (siphon ? layout.siphons[edge.siphon!].diameter * 0.35 : CHANNEL_UNDERSIDE) + under)
    }
    if (edge.kind === 'spout' || edge.kind === 'chute') {
      const [ax, ay] = edge.lipStart!, [bx, by] = edge.landing ?? edge.lipEnd!
      strip([ax, ay, edge.crest], [bx, by, edge.crest], edge.width / 2 + 0.16, CHANNEL_UNDERSIDE + 0.03 + under)
    }
  }
  for (const { at, direction: [dx, dy], z, size, width, kind } of layout.scoops) {
    const reach = size * (kind === 'pail' ? 0.45 : 0.75), low = z - size * (kind === 'pail' ? 0.36 : 0.1)
    strip([at[0] - dx * reach, at[1] - dy * reach, low], [at[0] + dx * reach, at[1] + dy * reach, low], width / 2 + 0.15, under)
  }
  for (const { at, direction: [dx, dy], width, bucketTop, travel } of layout.gates) {
    const low = bucketTop - travel - 0.3
    strip([at[0], at[1], low], [at[0] + dx * 0.75, at[1] + dy * 0.75, low], width / 2 + 0.2, under)
  }
  for (const tipper of layout.tippers) {
    const z = tipperLowest(tipper), [px, py] = tipper.pivot, [dx, dy] = tipper.direction, reach = TIPPER_ARM + 0.15
    strip([px - dx * reach, py - dy * reach, z], [px + dx * reach, py + dy * reach, z], TIPPER_RADIUS + 0.2, under)
  }
  /** An upright wheel: the ground dips under its round sweep. */
  const wheel = (centre: Vec2, direction: Vec2, z: number, radius: number, half: number) => {
    const l = Math.hypot(...direction) || 1, dx = direction[0] / l, dy = direction[1] / l
    const at = (s: number): [number, number, number] => [centre[0] + dx * s, centre[1] + dy * s, z - Math.sqrt(Math.max(0, radius * radius - s * s))]
    const steps = Math.max(4, Math.ceil(radius / 0.12))
    for (let k = -steps; k < steps; k++) strip(at(k / steps * radius), at((k + 1) / steps * radius), half, under)
  }
  for (const item of layout.wheels) wheel(item.center, item.direction, item.z, item.radius + 0.05, item.width / 2 + 0.15)
  for (const lift of layout.lifts) {
    if (lift.kind !== 'screw') { wheel(lift.center, lift.direction, lift.hub, lift.radius + 0.1, lift.width / 2 + 0.6); continue }
    const incline = lift.incline ?? 0.5, run = (lift.length ?? 4) * Math.cos(incline), rise = (lift.length ?? 4) * Math.sin(incline)
    const [x, y] = lift.center, l = Math.hypot(...lift.direction) || 1, dx = lift.direction[0] / l, dy = lift.direction[1] / l
    strip([x, y, lift.hub], [x + dx * (run + 0.4), y + dy * (run + 0.4), lift.hub + rise * (run + 0.4) / run], lift.radius + 0.15, (lift.radius + 0.06) / Math.cos(incline) + under)
  }
  const { source } = layout
  strip([source.tower[0], source.tower[1], source.lipZ], [source.lip[0], source.lip[1], source.lipZ], source.width / 2 + 0.2, 0.2 + under)
  return limit
}

export function buildTerrain(layout: GardenLayout): Terrain {
  const spec = layout.design.landscape ?? {}
  const slope = spec.hill === false ? 0 : Math.max(0.05, spec.hill ?? 0.62)
  const island = islandOutline(layout, slope)
  const bounds = boundsOf([island])
  const pad = CELL * 3
  const x0 = bounds.minX - pad, y0 = bounds.minY - pad
  const grid: TerrainGrid = {
    x0, y0, cell: CELL, width: Math.ceil((bounds.maxX - bounds.minX + 2 * pad) / CELL) + 1, height: Math.ceil((bounds.maxY - bounds.minY + 2 * pad) / CELL) + 1,
  }
  const count = grid.width * grid.height
  const outside = signedDistance(grid, [{ outer: island, holes: [] }], REACH)
  const inland = Float32Array.from(outside, d => -d)
  const vessels = layout.vessels.map(vessel => signedDistance(grid, vessel.footprint.map(region => ({ outer: region.outer, holes: [] })), REACH))
  const ceramic = new Float32Array(count).fill(FAR)
  for (const field of vessels) for (let c = 0; c < count; c++) if (field[c] < ceramic[c]) ceramic[c] = field[c]
  const [towerX, towerY] = layout.source.tower
  visitBand(grid, layout.source.tower, [towerX + 1e-4, towerY], REACH, (c, d) => { ceramic[c] = Math.min(ceramic[c], d - 0.36) })

  let heights = new Float32Array(count)
  if (slope > 0) layout.vessels.forEach((vessel, v) => {
    // A basin standing on an island of a lower one has no hillside of its own.
    const rim = vessel.footprint[0].outer
    if (layout.vessels.some(other => other !== vessel && other.top < vessel.top + 0.01 && rim.every(point => other.footprint.some(region => regionContains({ outer: region.outer, holes: [] }, point))))) return
    const top = hillTop(vessel)
    if (top < 0.1) return
    const reach = Math.min(REACH - 0.3, 1.3 * top / slope), field = vessels[v]
    for (let c = 0; c < count; c++) {
      if (field[c] >= reach + 0.3) continue
      const x = x0 + (c % grid.width) * CELL, y = y0 + Math.floor(c / grid.width) * CELL
      const d = Math.max(0, field[c])
      // A narrow shoulder along the wall, then a slope that rolls out into
      // the lawn; slow noise keeps it from looking turned on a lathe.
      const wander = (noise2(x * 0.55 + 7.3, y * 0.55 - 2.1) - 0.5) * 0.7 * Math.min(1, d)
      const reveal = (noise2(x * 0.4 - 11.7, y * 0.4 + 5.2) - 0.35) * 0.16
      const h = (top - Math.max(0, reveal)) * (1 - ease((d - 0.2 + wander) / reach))
      if (h > 0) heights[c] = blendMax(heights[c], h)
    }
  })
  for (const mound of spec.mounds ?? []) visitBand(grid, mound.at, [mound.at[0] + 1e-4, mound.at[1]], mound.radius, (c, d) => {
    heights[c] += mound.height * (1 - ease(d / mound.radius))
  })
  for (let c = 0; c < count; c++) {
    // The hill comes down before the island's edge, however tall it is, and
    // the open lawn undulates by a few centimetres.
    const x = x0 + (c % grid.width) * CELL, y = y0 + Math.floor(c / grid.width) * CELL, e = inland[c]
    const h = heights[c] + 0.075 * noise2(x * 0.7 + 31.4, y * 0.7) * smoothstep(0.5, 1.6, e)
    const run = Math.max(0, e - LEVEL_EDGE), bank = clamp(1.1 + 0.3 * (heights[c] - 1.5), 1.1, 1.8)
    const cap = bank * (run - 0.4 * (1 - Math.exp(-run / 0.4)))
    // Smooth minimum: the crest of the bank is rounded, not cut.
    const k = Math.min(0.6, h), near = k > 0 ? Math.max(0, k - Math.abs(h - cap)) / k : 0
    heights[c] = Math.max(0, Math.min(h, cap) - near * near * k * 0.25)
  }
  const limit = ceilings(layout, grid, vessels)
  const settleGround = () => { for (let c = 0; c < count; c++) heights[c] = Math.max(0, Math.min(heights[c], limit[c])) }
  settleGround()
  for (let pass = 0; pass < 3; pass++) { heights = blur(heights, grid) as Float32Array<ArrayBuffer>; settleGround() }
  for (let c = 0; c < count; c++) heights[c] *= smoothstep(LEVEL_EDGE, LEVEL_EDGE + 0.35, inland[c])

  const open = ceramic.slice()
  for (const edge of layout.edges) if (edge.path) for (let i = 1; i < edge.path.length; i++) {
    const a = edge.path[i - 1], b = edge.path[i]
    if (Math.min(a[2], b[2]) < 3) visitBand(grid, [a[0], a[1]], [b[0], b[1]], REACH, (c, d) => { open[c] = Math.min(open[c], d - 0.35) })
  }

  const sample = (field: Float32Array, beyond: number, x: number, y: number) => {
    const u = (x - x0) / CELL, v = (y - y0) / CELL, i = Math.floor(u), j = Math.floor(v)
    if (i < 0 || j < 0 || i >= grid.width - 1 || j >= grid.height - 1) return beyond
    const c = j * grid.width + i, s = u - i, t = v - j
    return (field[c] * (1 - s) + field[c + 1] * s) * (1 - t) + (field[c + grid.width] * (1 - s) + field[c + grid.width + 1] * s) * t
  }
  const height = (x: number, y: number) => sample(heights, 0, x, y)
  return {
    island, thickness: ISLAND_THICKNESS, bounds, grid, heights, ceramic, inland, open, height,
    ceramicAt: ([x, y]) => sample(ceramic, FAR, x, y),
    inlandAt: ([x, y]) => sample(inland, -FAR, x, y),
    normal(x, y) {
      const e = CELL, dx = (height(x + e, y) - height(x - e, y)) / (2 * e), dy = (height(x, y + e) - height(x, y - e)) / (2 * e), l = Math.hypot(dx, dy, 1)
      return [-dx / l, -dy / l, 1 / l]
    },
    settle(at, room) {
      let [x, y] = at
      const short = (field: Float32Array, beyond: number, need: number) => {
        const missing = need - sample(field, beyond, x, y)
        if (missing <= 0) return false
        const e = CELL, gx = sample(field, beyond, x + e, y) - sample(field, beyond, x - e, y), gy = sample(field, beyond, x, y + e) - sample(field, beyond, x, y - e), l = Math.hypot(gx, gy)
        const step = Math.min(0.12, missing + 0.01)
        // Off the measured band: head for the middle of the island.
        const cx = (bounds.minX + bounds.maxX) / 2 - x, cy = (bounds.minY + bounds.maxY) / 2 - y, away = Math.hypot(cx, cy) || 1
        x += (l > 1e-6 ? gx / l : cx / away) * step; y += (l > 1e-6 ? gy / l : cy / away) * step
        return true
      }
      for (let step = 0; step < 90; step++) {
        const moved = short(open, FAR, room), back = short(inland, -FAR, Math.min(0.55, 0.25 + room * 0.4))
        if (!moved && !back) break
      }
      return [x, y]
    },
  }
}

const cache = new WeakMap<GardenLayout, Terrain>()

/** One terrain per compiled garden. */
export function gardenTerrain(layout: GardenLayout): Terrain {
  let terrain = cache.get(layout)
  if (!terrain) { terrain = buildTerrain(layout); cache.set(layout, terrain) }
  return terrain
}

// ---------------------------------------------------------------------------
// Meshes

/** Colours of the ground: fresh spring turf under pale stone. */
const GROUND = {
  turf: '#97ba7c', moss: '#79a568', straw: '#b4c68a', gravel: '#eee5d3', soil: '#a07a58', rock: '#d9d0c1', paving: '#e2dacb',
}

const GROUND_GLSL = /* glsl */ `
  uniform vec3 uTurf;
  uniform vec3 uMoss;
  uniform vec3 uStraw;
  uniform vec3 uGravel;
  uniform vec3 uSoil;
  uniform vec3 uRock;
  uniform vec3 uPaving;
  float landHash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
  float landNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
    return mix(mix(landHash(i), landHash(i + vec2(1.0, 0.0)), u.x), mix(landHash(i + vec2(0.0, 1.0)), landHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float landNoise3(vec3 p) {
    float k = floor(p.z), f = fract(p.z);
    return mix(landNoise(p.xy + k * vec2(37.1, 17.7)), landNoise(p.xy + (k + 1.0) * vec2(37.1, 17.7)), f * f * (3.0 - 2.0 * f));
  }
  /** Turf seen from above: broad drifts of moss and dry grass. */
  vec3 landTurf(vec2 p) {
    float drift = landNoise(p * 0.45 + 3.7) * 0.72 + landNoise(p * 1.5 - 8.1) * 0.28;
    float patchy = landNoise(p * 4.3 + 21.0);
    vec3 turf = mix(uTurf, uMoss, smoothstep(0.42, 0.72, drift + (patchy - 0.5) * 0.25));
    return mix(turf, uStraw, smoothstep(0.6, 0.86, landNoise(p * 0.8 + 40.0) + (patchy - 0.5) * 0.3) * 0.55);
  }
  /** Lie of short grass: three layers of blades crossing each other, brightest on top. Read in 3D, so banks do not stretch it. */
  float landBlades(vec3 p) {
    vec2 q = p.xy + p.z * vec2(0.61, 0.83);
    float a = landNoise(vec2(dot(q, vec2(0.94, 0.34)) * 96.0, dot(q, vec2(-0.34, 0.94)) * 19.0));
    float b = landNoise(vec2(dot(q, vec2(0.17, 0.98)) * 88.0, dot(q, vec2(-0.98, 0.17)) * 17.0) + 31.0);
    float c = landNoise(vec2(dot(q, vec2(-0.77, 0.64)) * 104.0, dot(q, vec2(-0.64, -0.77)) * 21.0) + 67.0);
    return max(a, max(b, c) * 0.94);
  }`

/** Pebbles and flagstones: nearest cell (F1), second nearest (F2) and its id. */
const CELLS_GLSL = /* glsl */ `
  vec4 landCells(vec2 p) {
    vec2 base = floor(p), f = fract(p), nearest = vec2(0.0);
    float f1 = 8.0, f2 = 8.0, id = 0.0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 o = vec2(float(i), float(j)), c = base + o;
      vec2 r = o + vec2(landHash(c + 5.1), landHash(c + 71.7)) * 0.8 + 0.1 - f;
      float d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; id = landHash(c + 13.3); nearest = r; } else if (d < f2) f2 = d;
    }
    return vec4(sqrt(f1), sqrt(f2), id, atan(nearest.y, nearest.x));
  }`

type Shader = { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> }

const groundUniforms = () => ({
  uTurf: { value: new THREE.Color(GROUND.turf) }, uMoss: { value: new THREE.Color(GROUND.moss) }, uStraw: { value: new THREE.Color(GROUND.straw) },
  uGravel: { value: new THREE.Color(GROUND.gravel) }, uSoil: { value: new THREE.Color(GROUND.soil) }, uRock: { value: new THREE.Color(GROUND.rock) },
  uPaving: { value: new THREE.Color(GROUND.paving) },
})
type GroundUniforms = ReturnType<typeof groundUniforms>

function passWorld(shader: Shader, uniforms: Record<string, THREE.IUniform>): void {
  Object.assign(shader.uniforms, uniforms)
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vLand;\nvarying vec3 vLandNormal;')
    .replace('#include <project_vertex>', `#include <project_vertex>
      vLand = (modelMatrix * vec4(transformed, 1.0)).xyz;
      vLandNormal = normalize(mat3(modelMatrix) * objectNormal);`)
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\nvarying vec3 vLand;\nvarying vec3 vLandNormal;\n${GROUND_GLSL}\n${CELLS_GLSL}`)
}

/** The top of the island: turf, thinner on banks, and the authored patches. */
function createLawnMaterial(uniforms: GroundUniforms): THREE.MeshStandardMaterial {
  // An open sheet: the hill itself has to shade the lawn behind it.
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.96, metalness: 0, envMapIntensity: 0.75, shadowSide: THREE.DoubleSide })
  material.onBeforeCompile = shader => {
    passWorld(shader, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aCover;\nvarying vec4 vCover;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCover = aCover;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec4 vCover;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec2 landP = vLand.xy;
        // Detail fades out before it is finer than a pixel.
        float landPixel = max(length(dFdx(landP)), length(dFdy(landP)));
        float fine = 1.0 - smoothstep(0.004, 0.016, landPixel), mid = 1.0 - smoothstep(0.012, 0.06, landPixel);
        float wobble = landNoise(landP * 7.0) - 0.5;
        vec3 ground = landTurf(landP);
        // Blades: light tips over a dark thatch, in soft whorls.
        float tuft = landNoise3(vLand * vec3(8.0, 8.0, 6.0)), blade = landBlades(vLand);
        float nap = (landNoise3(vLand * 27.0) - 0.5) * (1.0 - smoothstep(0.012, 0.034, landPixel));
        ground *= 1.0 + (tuft - 0.5) * 0.16 * mid + nap * 0.34 * (1.0 - fine * 0.7) + (blade - 0.68) * 0.95 * fine;
        vec2 landSlope = (vec2(tuft, landNoise3(vLand * vec3(8.0, 8.0, 6.0) + 5.3)) - 0.5) * 0.45 * mid + (vec2(blade, landNoise(landP * 70.0)) - 0.6) * 0.45 * fine;
        // Moss: a low, dense cushion.
        float moss = smoothstep(-0.02, 0.1, vCover.w + wobble * 0.18);
        ground = mix(ground, uMoss * (0.74 + 0.4 * landNoise3(vLand * 13.0) + (blade - 0.68) * 0.5 * fine), moss);
        landSlope = mix(landSlope, (vec2(landNoise3(vLand * 13.0 + 0.4), landNoise3(vLand * 13.0 - 9.4)) - 0.5) * 0.8 * mid, moss * 0.7);
        // Steep banks hold less grass: thin turf over mossy soil.
        float steep = 1.0 - smoothstep(0.34, 0.62, vLandNormal.z + (landNoise3(vLand * 2.3) - 0.5) * 0.14);
        ground = mix(ground, mix(uMoss * 0.8, uSoil * 0.95, landNoise3(vLand * 5.0) * 0.7) * (0.9 + (blade - 0.68) * 0.6 * fine), steep * 0.6);
        // Loose pebbles: gravel patches, and a narrow drain strip where the
        // ground meets the ceramic.
        float drain = 1.0 - smoothstep(0.075, 0.115, vCover.x + wobble * 0.05);
        float gravel = max(drain, smoothstep(-0.012, 0.018, vCover.y + wobble * 0.05));
        if (gravel > 0.001) {
          vec4 pebble = landCells(landP * 27.0);
          float pebbles = 1.0 - smoothstep(0.004, 0.02, landPixel);
          vec3 loose = uGravel * mix(0.93, (0.76 + 0.42 * pebble.z) * mix(0.6, 1.04, smoothstep(0.02, 0.32, pebble.y - pebble.x)), pebbles) * (0.94 + 0.12 * landNoise(landP * 1.3));
          loose *= mix(vec3(1.0), vec3(1.05, 0.99, 0.92), landHash(vec2(pebble.z, 3.0)) * pebbles);
          ground = mix(ground, loose, gravel);
          landSlope = mix(landSlope, -vec2(cos(pebble.w), sin(pebble.w)) * pebble.x * 0.9 * pebbles, gravel);
        }
        // Flagstones with mossy joints.
        float paved = smoothstep(-0.006, 0.006, vCover.z);
        float pavedGloss = 0.0;
        if (paved > 0.001) {
          vec4 flag = landCells(landP * 2.3 + vec2(landNoise(landP * 2.0), landNoise(landP * 2.0 + 9.0)) * 0.25);
          float joint = 1.0 - smoothstep(0.05, 0.085, flag.y - flag.x + landPixel * 1.5);
          vec3 slab = uPaving * (0.86 + 0.24 * flag.z + (landNoise(landP * 31.0) - 0.5) * 0.12 * mid);
          ground = mix(ground, mix(slab, uMoss * 0.75, joint), paved);
          landSlope = mix(landSlope, (vec2(landHash(vec2(flag.z, 1.0)), landHash(vec2(flag.z, 2.0))) - 0.5) * 0.06, paved * (1.0 - joint));
          pavedGloss = paved * (1.0 - joint);
        }
        diffuseColor.rgb *= ground;`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.7, max(pavedGloss, gravel * 0.5));')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal = normalize(normal + mat3(viewMatrix) * vec3(-landSlope, 0.0));`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        // Ground beside a wall sees less of the sky.
        float landContact = mix(0.66, 1.0, smoothstep(0.0, 0.45, vCover.x));
        reflectedLight.indirectDiffuse *= landContact;
        reflectedLight.directDiffuse *= mix(1.0, landContact, 0.25);`)
  }
  material.customProgramCacheKey = () => 'garden-lawn-v1'
  return writeHeight(material)
}

/** The cut side of the slab: an overhang of turf, soil, then bedded stone. */
function createSlabMaterial(uniforms: GroundUniforms): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0, envMapIntensity: 0.55 })
  material.onBeforeCompile = shader => {
    passWorld(shader, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aAlong;\nvarying float vAlong;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlong = aAlong;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vAlong;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec2 face = vec2(vAlong, vLand.z);
        float facePixel = max(length(dFdx(face)), length(dFdy(face)));
        float fine = 1.0 - smoothstep(0.004, 0.016, facePixel), mid = 1.0 - smoothstep(0.03, 0.11, facePixel);
        float ragged = landNoise(vec2(vAlong * 9.0, 2.0)) * 0.6 + landNoise(vec2(vAlong * 31.0, 7.0)) * 0.4;
        vec3 turf = landTurf(vLand.xy) * (1.0 + (landBlades(vLand) - 0.68) * 0.95 * fine + (landNoise3(vLand * vec3(8.0, 8.0, 6.0)) - 0.5) * 0.3 * mid);
        turf *= mix(0.7, 1.0, smoothstep(-0.14, -0.03, vLand.z));
        vec3 earth = uSoil * (0.8 + 0.4 * landNoise(face * vec2(5.0, 16.0)) + (landNoise(face * 60.0) - 0.5) * 0.35 * fine);
        // Pebbles sit in the soil here and there.
        vec4 grit = landCells(face * vec2(9.0, 13.0) + landNoise(face * 6.0) * 0.8);
        earth = mix(earth, mix(uSoil * 1.25, uRock * 0.8, grit.z), step(0.8, grit.z) * (1.0 - smoothstep(0.12, 0.3 * grit.z, grit.x)) * 0.8 * mid);
        // Beds of stone, each course its own shade, split by a few joints.
        float dip = landNoise(vec2(vAlong * 0.35, 4.0)) * 0.09 + landNoise(vec2(vAlong * 1.6, 9.0)) * 0.03 + landNoise(face * vec2(5.0, 7.0)) * 0.035;
        float course = (vLand.z + dip + 0.035) / 0.135, layer = floor(course), within = fract(course);
        float block = vAlong * 1.9 + landHash(vec2(layer, 3.0)) * 9.0 + landNoise(vec2(vAlong * 1.7, layer * 5.0)) * 1.3 + within * 0.12;
        float tone = landHash(vec2(layer, 11.0)) * 0.5 + landHash(vec2(floor(block), layer)) * 0.5;
        float crack = max((1.0 - smoothstep(0.03, 0.1, min(within, 1.0 - within))), 1.0 - smoothstep(0.012, 0.035, min(fract(block), 1.0 - fract(block))));
        vec3 stone = uRock * (0.84 + 0.3 * tone + (landNoise(face * vec2(7.0, 11.0)) - 0.5) * 0.3 * mid + (landNoise(face * vec2(29.0, 37.0)) - 0.5) * 0.18 * fine);
        stone = mix(stone, uRock * 0.42, crack * 0.7);
        stone = mix(stone, uMoss * 0.8, smoothstep(0.62, 0.85, landNoise(face * vec2(1.6, 4.0) + 17.0)) * 0.45);
        float soilLine = -0.25 - dip * 0.35 - ragged * 0.03, turfLine = -0.112 - ragged * 0.05;
        vec3 side = mix(stone, earth, smoothstep(soilLine - 0.012, soilLine + 0.012, vLand.z));
        side = mix(side, turf, smoothstep(turfLine - 0.008, turfLine + 0.008, vLand.z));
        diffuseColor.rgb *= side;
        float relief = (landNoise(face * vec2(14.0, 30.0)) - 0.5) * 0.5 * mid + (landNoise(face * 52.0) - 0.5) * 0.4 * fine;`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal = normalize(normal + mat3(viewMatrix) * vec3(relief * 0.5, -relief * 0.5, relief * 0.7 + crack * 0.25 * step(vLand.z, soilLine)));`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        // Less sky under the overhang and towards the studio floor.
        float shelter = mix(0.62, 1.0, smoothstep(-0.72, -0.4, vLand.z)) * mix(1.0, 0.72, smoothstep(-0.24, -0.15, vLand.z) * step(vLand.z, turfLine));
        reflectedLight.indirectDiffuse *= shelter;`)
  }
  material.customProgramCacheKey = () => 'garden-slab-v1'
  return writeHeight(material)
}

/** Tufts take the colour of the turf they grow from, dark at the root. */
function createTuftMaterial(uniforms: GroundUniforms): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0, side: THREE.DoubleSide, envMapIntensity: 0.75 })
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vRoot;\nvarying vec2 vTip;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vRoot = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xy;
        vTip = vec2(position.z, instanceMatrix[3][0] * 3.7 + instanceMatrix[3][1] * 5.3);`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec2 vRoot;\nvarying vec2 vTip;\n${GROUND_GLSL}`)
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= landTurf(vRoot) * mix(0.7, 1.28 + 0.2 * fract(sin(vTip.y) * 437.5), vTip.x);')
      // Both faces of a blade are lit like the lawn it stands in.
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal = normalize(vNormal);')
  }
  material.customProgramCacheKey = () => 'garden-lawn-tufts-v1'
  return writeHeight(material)
}

/** Contact shading of the island on the studio floor is measured this far out (m). */
const HALO = 3

/**
 * The studio floor: exactly the backdrop's colour, darkened only by the sun's
 * shadow and by the slab standing on it, so it has no horizon and no edge.
 */
function createStudioFloorMaterial(background: THREE.IUniform<THREE.Color>, halo: THREE.DataTexture, bounds: THREE.Vector4): THREE.ShadowMaterial {
  const material = new THREE.ShadowMaterial({ transparent: false })
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, { uBackgroundColor: background, uHalo: { value: halo }, uHaloBounds: { value: bounds } })
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vFloor;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFloor = (modelMatrix * vec4(position, 1.0)).xy;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uBackgroundColor;\nuniform sampler2D uHalo;\nuniform vec4 uHaloBounds;\nvarying vec2 vFloor;')
      .replace('gl_FragColor = vec4( color, opacity * ( 1.0 - getShadowMask() ) );', `
        float gap = texture2D(uHalo, (vFloor - uHaloBounds.xy) / uHaloBounds.zw).r * ${HALO.toFixed(1)};
        float contact = 1.0 - 0.4 * exp(-gap * 5.0) - 0.2 * exp(-gap * gap * 0.9) * smoothstep(${HALO.toFixed(1)}, ${(HALO * 0.6).toFixed(1)}, gap);
        // The sun's shadow dissolves with distance: only the slab and what
        // stands at its edge throw one, soft and without stray flecks.
        float thrown = smoothstep(0.12, 1.0, 1.0 - getShadowMask()) * (1.0 - smoothstep(0.5, 2.4, gap));
        vec3 shade = mix(vec3(1.0), vec3(0.70, 0.69, 0.70), thrown) * mix(vec3(0.62, 0.58, 0.55), vec3(1.0), contact);
        // Sunlight pools on the floor around the island and fades into the page.
        float pool = 1.0 - smoothstep(0.0, ${HALO.toFixed(1)}, gap);
        shade *= mix(vec3(1.0), vec3(1.16, 1.09, 0.99), pool * pool * (1.0 - thrown));
        // Straight to the screen the backdrop is already display-encoded.
        #ifdef TONE_MAPPING
          shade = pow(shade, vec3(0.4545));
        #endif
        gl_FragColor = vec4(uBackgroundColor * shade, 1.0);`)
      .replace('#include <tonemapping_fragment>', '')
      .replace('#include <colorspace_fragment>', '')
  }
  material.customProgramCacheKey = () => 'garden-studio-floor-v2'
  return material
}

/** Turf over the terrain grid, cut cleanly along the island's edge and left out under the basins. */
function lawnGeometry(layout: GardenLayout, terrain: Terrain): THREE.BufferGeometry {
  const { grid, heights, ceramic, inland } = terrain
  const { width, height, cell, x0, y0 } = grid
  const patch = (kind: 'gravel' | 'paving' | 'moss') => {
    const outlines = (layout.design.landscape?.patches ?? []).filter(item => item.kind === kind).map(item => item.outline)
    return outlines.length ? signedDistance(grid, regions(polygon(...outlines)), 1) : null
  }
  const covers = [patch('gravel'), patch('paving'), patch('moss')]
  const positions: number[] = [], normals: number[] = [], cover: number[] = [], index: number[] = []
  const ids = new Int32Array(width * height).fill(-1), cuts = new Map<number, number>()
  const at = (c: number, k: number) => k === 0 ? Math.max(-1, Math.min(3, ceramic[c])) : -Math.max(-1, Math.min(1, covers[k - 1]?.[c] ?? 1))
  const push = (a: number, b: number, t: number) => {
    const mix = (f: (c: number) => number) => f(a) + (f(b) - f(a)) * t
    const x = mix(c => c % width) * cell + x0, y = mix(c => Math.floor(c / width)) * cell + y0
    positions.push(x, y, mix(c => heights[c]))
    normals.push(...terrain.normal(x, y))
    for (let k = 0; k < 4; k++) cover.push(mix(c => at(c, k)))
    return positions.length / 3 - 1
  }
  const vertex = (c: number) => ids[c] >= 0 ? ids[c] : (ids[c] = push(c, c, 0))
  // The turf lip starts a little inside the edge, just below this sheet.
  const EDGE = 0.06
  const cut = (a: number, b: number) => {
    const key = Math.min(a, b) * width * height + Math.max(a, b)
    let id = cuts.get(key)
    if (id === undefined) { id = push(a, b, (EDGE - inland[a]) / (inland[b] - inland[a])); cuts.set(key, id) }
    return id
  }
  for (let j = 0; j + 1 < height; j++) for (let i = 0; i + 1 < width; i++) {
    const a = j * width + i, b = a + 1, c = b + width, d = a + width
    // Under a basin only a strip inside its wall is kept: the rim hides it.
    if (Math.max(ceramic[a], ceramic[b], ceramic[c], ceramic[d]) < -0.02) continue
    if (Math.max(inland[a], inland[b], inland[c], inland[d]) <= EDGE) continue
    for (const triangle of [[a, b, c], [a, c, d]]) {
      const polygonIds: number[] = []
      triangle.forEach((p, k) => {
        const q = triangle[(k + 1) % 3], pIn = inland[p] > EDGE, qIn = inland[q] > EDGE
        if (pIn) polygonIds.push(vertex(p))
        if (pIn !== qIn) polygonIds.push(cut(p, q))
      })
      for (let k = 2; k < polygonIds.length; k++) index.push(polygonIds[0], polygonIds[k - 1], polygonIds[k])
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setAttribute('aCover', new THREE.Float32BufferAttribute(cover, 4))
  geometry.setIndex(index)
  geometry.computeBoundingSphere()
  return geometry
}

/** Profile of the slab's side: outward offset and height of each row. */
const SLAB_PROFILE: readonly (readonly [number, number, number])[] = [
  // The rounded, overhanging lip of turf (offset, height, roughness).
  [-0.16, -0.006, 0], [-0.07, -0.005, 0], [-0.02, -0.013, 0], [0.014, -0.03, 0.004], [0.034, -0.058, 0.01], [0.036, -0.09, 0.016], [0.02, -0.122, 0.02], [-0.008, -0.142, 0.02],
  // Soil, set back under it.
  [-0.03, -0.16, 0.014], [-0.036, -0.2, 0.018], [-0.028, -0.245, 0.024], [-0.008, -0.262, 0.03],
  // Bedded stone: a plinth that stands forward again, so it is seen from above.
  [0.03, -0.278, 0.045], [0.05, -0.305, 0.05], [0.052, -0.385, 0.055], [0.028, -0.41, 0.045], [0.04, -0.435, 0.055], [0.044, -0.52, 0.06],
  [0.006, -0.548, 0.05], [0.018, -0.572, 0.055], [0.01, -0.66, 0.05], [-0.05, -ISLAND_THICKNESS, 0.03],
]

function slabGeometry(terrain: Terrain): THREE.BufferGeometry {
  const step = 0.15, ring = resampleRing(terrain.island, step), n = ring.length, rows = SLAB_PROFILE.length
  const positions: number[] = [], along: number[] = [], index: number[] = []
  for (let i = 0; i <= n; i++) {
    const p = ring[i % n], before = ring[(i + n - 1) % n], after = ring[(i + 1) % n]
    const tx = after[0] - before[0], ty = after[1] - before[1], l = Math.hypot(tx, ty) || 1, nx = ty / l, ny = -tx / l
    // The noise runs around the ring and has to close on itself: it is read
    // from the point's own place, not from the arc length.
    SLAB_PROFILE.forEach(([out, z, rough]) => {
      const course = z < -0.27 ? Math.round(z / 0.12) * 7.3 : z * 9
      const bump = (noise2(p[0] * 2.1 + course, p[1] * 2.1 - course) - 0.5) * 1.5 + (noise2(p[0] * 6.3 - course, p[1] * 6.3 + 11) - 0.5) * 0.8
      const o = out + bump * rough
      positions.push(p[0] + nx * o, p[1] + ny * o, z)
      along.push(i * step)
    })
  }
  for (let i = 0; i < n; i++) for (let k = 0; k + 1 < rows; k++) {
    const a = i * rows + k, b = a + 1, c = a + rows, d = c + 1
    index.push(a, b, c, c, b, d)
  }
  // The underside closes the slab for low cameras.
  const foot = Array.from({ length: n }, (_, i) => new THREE.Vector2(positions[(i * rows + rows - 1) * 3], positions[(i * rows + rows - 1) * 3 + 1]))
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(foot, [])) index.push(a * rows + rows - 1, c * rows + rows - 1, b * rows + rows - 1)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('aAlong', new THREE.Float32BufferAttribute(along, 1))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  // Close the seam where the ring meets itself.
  const normal = geometry.getAttribute('normal')
  for (let k = 0; k < rows; k++) {
    const a = k, b = n * rows + k
    const sum = new THREE.Vector3(normal.getX(a) + normal.getX(b), normal.getY(a) + normal.getY(b), normal.getZ(a) + normal.getZ(b)).normalize()
    normal.setXYZ(a, sum.x, sum.y, sum.z); normal.setXYZ(b, sum.x, sum.y, sum.z)
  }
  return geometry
}

/** A few tapering blades fanning out of one root, unit height, normals up. */
function tuftGeometry(): THREE.BufferGeometry {
  const positions: number[] = [], normals: number[] = []
  for (let k = 0; k < 6; k++) {
    const a = k * 2.399963, lean = 0.2 + (k % 3) * 0.17, w = 0.08, tall = 0.62 + ((k * 5) % 6) / 6 * 0.38
    const cx = Math.cos(a), cy = Math.sin(a), rx = cx * 0.13 * (k % 3), ry = cy * 0.13 * (k % 3)
    positions.push(rx - cy * w, ry + cx * w, 0, rx + cy * w, ry - cx * w, 0, rx + cx * lean, ry + cy * lean, tall)
    for (let v = 0; v < 3; v++) normals.push(cx * 0.25, cy * 0.25, 1)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  return geometry
}

/** An irregular flat stone, about 1 m across and 1 high, softly rounded. */
function steppingStoneGeometry(): THREE.BufferGeometry {
  const around = 28, positions: number[] = [], index: number[] = []
  const rows = [[1.0, -1], [1.0, 0.45], [0.965, 0.75], [0.9, 0.93], [0.78, 1.0], [0.4, 1.02]]
  for (const [scale, z] of rows) for (let i = 0; i < around; i++) {
    const a = i / around * Math.PI * 2
    const r = 0.5 * (1 + 0.09 * Math.sin(a * 2 + 0.6) + 0.06 * Math.sin(a * 3 + 2.1) + 0.03 * Math.sin(a * 5))
    positions.push(Math.cos(a) * r * scale, Math.sin(a) * r * scale, z)
  }
  positions.push(0, 0, 1.02)
  for (let row = 0; row + 1 < rows.length; row++) for (let i = 0; i < around; i++) {
    const a = row * around + i, b = row * around + (i + 1) % around
    index.push(a, b, a + around, b, b + around, a + around)
  }
  const last = (rows.length - 1) * around
  for (let i = 0; i < around; i++) index.push(last + i, last + (i + 1) % around, rows.length * around)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  return geometry
}

/** Spots for the stepping stones along the authored paths, on open ground only. */
export function steppingStones(layout: GardenLayout, terrain: Terrain): { at: Vec2; heading: number; size: number }[] {
  const stones: { at: Vec2; heading: number; size: number }[] = []
  // A path leads past the planting, not under it.
  const planted = layout.design.plants.filter(plant => plant.z === undefined).map(plant => ({
    at: terrain.settle(plant.at, 0.12 + 0.24 * plant.scale), room: plant.scale * (plant.kind === 'stones' ? 0.6 : plant.kind === 'flowers' || plant.kind === 'fern' ? 0.3 : 0.18),
  }))
  ;(layout.design.landscape?.paths ?? []).forEach((path, p) => {
    let due = 0
    for (let i = 1; i < path.length; i++) {
      const [ax, ay] = path[i - 1], [bx, by] = path[i], length = Math.hypot(bx - ax, by - ay)
      while (due <= length && length > 0) {
        const n = stones.length + p * 17, side = (n % 2 ? 1 : -1) * 0.05 + (hash2(n, 3) - 0.5) * 0.06
        const ux = (bx - ax) / length, uy = (by - ay) / length
        const at: Vec2 = [ax + ux * due - uy * side, ay + uy * due + ux * side]
        const size = 0.42 + hash2(n, 8) * 0.12
        const c = Math.round((at[1] - terrain.grid.y0) / CELL) * terrain.grid.width + Math.round((at[0] - terrain.grid.x0) / CELL)
        if ((terrain.ceramic[c] ?? 0) > size * 0.5 + 0.03 && (terrain.inland[c] ?? 0) > size * 0.5 + 0.1
          && planted.every(plant => Math.hypot(plant.at[0] - at[0], plant.at[1] - at[1]) > plant.room + size * 0.5)) stones.push({ at, heading: Math.atan2(uy, ux) + (hash2(n, 5) - 0.5) * 0.7, size })
        due += 0.56 + hash2(n, 6) * 0.06
      }
      due -= length
    }
  })
  return stones
}

/** Where to plant the authored flower patches: a loose, even scatter. */
export function flowerSpots(layout: GardenLayout, terrain: Terrain): { at: Vec2; scale: number }[] {
  const spots: { at: Vec2; scale: number }[] = []
  for (const patch of layout.design.landscape?.patches ?? []) if (patch.kind === 'flowers') {
    const region: Region = { outer: patch.outline, holes: [] }, box = boundsOf([patch.outline]), step = Math.max(0.42, Math.sqrt(regionArea(region) / 60))
    for (let j = 0, y = box.minY; y <= box.maxY; j++, y += step * 0.87) for (let i = 0, x = box.minX; x <= box.maxX; i++, x += step) {
      const at: Vec2 = [x + ((j % 2) * 0.5 + (hash2(i, j + 40) - 0.5) * 0.7) * step, y + (hash2(i + 40, j) - 0.5) * 0.7 * step]
      if (!regionContains(region, at) || terrain.ceramicAt(at) < 0.25 || terrain.inlandAt(at) < 0.3) continue
      spots.push({ at, scale: 0.75 + hash2(i + 9, j + 9) * 0.45 })
    }
  }
  return [...spots, ...wildflowers(layout, terrain)]
}

/** Drifts of wildflowers in the open lawn, clear of basins, paths, stones and other plants. */
function wildflowers(layout: GardenLayout, terrain: Terrain): { at: Vec2; scale: number }[] {
  const { grid, inland, open } = terrain, patches = (layout.design.landscape?.patches ?? []).map(patch => ({ outer: patch.outline, holes: [] } as Region))
  const taken = [...steppingStones(layout, terrain).map(stone => stone.at), ...outcrops(layout, terrain).map(rock => rock.at), ...layout.design.plants.map(plant => plant.at)]
  const spots: { at: Vec2; order: number }[] = []
  for (let j = 0; j < grid.height; j += 3) for (let i = 0; i < grid.width; i += 3) {
    const c = j * grid.width + i, at: Vec2 = [grid.x0 + i * CELL, grid.y0 + j * CELL]
    if (open[c] < 0.55 || inland[c] < 0.5 || terrain.normal(at[0], at[1])[2] < 0.8) continue
    if (patches.some(region => regionContains(region, at)) || taken.some(other => Math.hypot(other[0] - at[0], other[1] - at[1]) < 0.75)) continue
    spots.push({ at, order: hash2(i + 3, j + 77) })
  }
  spots.sort((a, b) => a.order - b.order)
  const chosen: { at: Vec2; scale: number }[] = []
  for (const { at, order } of spots) {
    if (chosen.length >= 8) break
    if (chosen.every(other => Math.hypot(other.at[0] - at[0], other.at[1] - at[1]) > 1.9)) chosen.push({ at, scale: 0.8 + hash2(chosen.length, order * 99) * 0.4 })
  }
  return chosen
}

/** Boulders showing through the turf of the steeper banks, in loose clusters. */
export function outcrops(layout: GardenLayout, terrain: Terrain): { at: Vec2; size: number; turn: number }[] {
  const { grid, inland, open } = terrain, rocks: { at: Vec2; size: number; turn: number }[] = []
  const bare = (layout.design.landscape?.patches ?? []).map(patch => ({ outer: patch.outline, holes: [] } as Region)), path = steppingStones(layout, terrain)
  const free = (x: number, y: number, size: number) => {
    const c = Math.round((y - grid.y0) / CELL) * grid.width + Math.round((x - grid.x0) / CELL)
    return open[c] > size + 0.3 && inland[c] > size + 0.35 && !bare.some(region => regionContains(region, [x, y]))
      && path.every(stone => Math.hypot(stone.at[0] - x, stone.at[1] - y) > size + 0.45) && layout.design.plants.every(plant => Math.hypot(plant.at[0] - x, plant.at[1] - y) > size + 0.35)
  }
  const spots: { x: number; y: number; order: number }[] = []
  for (let j = 0; j < grid.height; j += 2) for (let i = 0; i < grid.width; i += 2) {
    const x = grid.x0 + i * CELL, y = grid.y0 + j * CELL, [, , nz] = terrain.normal(x, y)
    if (nz < 0.8 && free(x, y, 0.3)) spots.push({ x, y, order: hash2(i, j) + (nz - 0.6) * 1.5 })
  }
  spots.sort((a, b) => a.order - b.order)
  const chosen: { x: number; y: number }[] = []
  for (const spot of spots) {
    if (chosen.length >= 14) break
    if (chosen.some(other => Math.hypot(other.x - spot.x, other.y - spot.y) < 2.3)) continue
    chosen.push(spot)
    const n = chosen.length, a = hash2(n, 60) * Math.PI * 2, lead = 0.2 + hash2(n, 61) * 0.16
    ;[1, 0.66, 0.4, 0.3].slice(0, 2 + n % 3).forEach((share, k) => {
      const size = lead * share, d = k ? lead * (0.85 + share * 0.75) : 0, b = a + [0, 0, 2.2, 3.9][k]
      const x = spot.x + Math.cos(b) * d, y = spot.y + Math.sin(b) * d
      if (free(x, y, size)) rocks.push({ at: [x, y], size, turn: hash2(n, 70 + k) * Math.PI * 2 })
    })
  }
  return rocks
}

export class GardenLandscape {
  readonly group = new THREE.Group()
  /** Backdrop colour in the output's own space (scene-linear for the post pipeline, else display-encoded). */
  readonly background: THREE.IUniform<THREE.Color> = { value: new THREE.Color(0xf0e7da) }
  private readonly disposables: { dispose(): void }[] = []

  constructor(layout: GardenLayout, readonly terrain: Terrain) {
    this.group.name = 'garden-landscape'
    const uniforms = groundUniforms()
    const add = (mesh: THREE.Mesh, name: string, cast: boolean) => {
      mesh.name = name; mesh.castShadow = cast; mesh.receiveShadow = true
      this.disposables.push(mesh.geometry, mesh.material as THREE.Material)
      if (mesh instanceof THREE.InstancedMesh) this.disposables.push(mesh)
      this.group.add(mesh)
    }
    add(new THREE.Mesh(lawnGeometry(layout, terrain), createLawnMaterial(uniforms)), 'garden-island-lawn', true)
    add(new THREE.Mesh(slabGeometry(terrain), createSlabMaterial(uniforms)), 'garden-island-slab', true)
    const stones = steppingStones(layout, terrain)
    if (stones.length) add(this.stones(stones), 'garden-stepping-stones', true)
    const rocks = outcrops(layout, terrain)
    if (rocks.length) add(this.rocks(rocks), 'garden-outcrops', true)
    const tufts = this.tufts(layout, stones, createTuftMaterial(uniforms))
    add(tufts, 'garden-lawn-tufts', false)
    add(this.studioFloor(), 'garden-studio-floor', false)
  }

  private stones(stones: { at: Vec2; heading: number; size: number }[]): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(steppingStoneGeometry(), createStoneMaterial(0.25), stones.length)
    const matrix = new THREE.Matrix4(), color = new THREE.Color(), base = new THREE.Color(GROUND.paving)
    stones.forEach(({ at: [x, y], heading, size }, i) => {
      // Laid nearly level: the uphill edge sinks in, the lower one stands proud.
      const n = this.terrain.normal(x, y), up = new THREE.Vector3(n[0] * 0.5, n[1] * 0.5, 1).normalize()
      const tilt = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), up)
      const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), heading + Math.PI / 2)
      matrix.compose(new THREE.Vector3(x, y, this.terrain.height(x, y) - 0.012), tilt.multiply(turn), new THREE.Vector3(size * 1.12, size * 0.9, 0.045))
      mesh.setMatrixAt(i, matrix)
      mesh.setColorAt(i, color.copy(base).multiplyScalar(0.86 + hash2(i, 21) * 0.2))
    })
    mesh.computeBoundingSphere()
    return mesh
  }

  private rocks(rocks: ReturnType<typeof outcrops>): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(boulderGeometry(3), createStoneMaterial(0.7), rocks.length)
    const matrix = new THREE.Matrix4(), color = new THREE.Color(), base = new THREE.Color(GROUND.rock)
    rocks.forEach(({ at: [x, y], size, turn }, i) => {
      // Bedded square to the bank, two thirds buried.
      const n = this.terrain.normal(x, y), out = new THREE.Vector3(n[0], n[1], n[2] + 0.35).normalize()
      const lie = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), out).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), turn))
      matrix.compose(new THREE.Vector3(x, y, this.terrain.height(x, y) + size * 0.06), lie, new THREE.Vector3(size * 1.2, size * 0.9, size * 0.62))
      mesh.setMatrixAt(i, matrix)
      mesh.setColorAt(i, color.copy(base).multiplyScalar(0.84 + hash2(i, 33) * 0.16))
    })
    mesh.computeBoundingSphere()
    return mesh
  }

  /** Short grass standing in the turf, denser in drifts; none on stone, gravel or paths. */
  private tufts(layout: GardenLayout, stones: { at: Vec2; size: number }[], material: THREE.Material): THREE.InstancedMesh {
    const { terrain } = this, { grid, ceramic, inland, bounds } = terrain
    const bare = (layout.design.landscape?.patches ?? []).filter(patch => patch.kind !== 'flowers').map(patch => ({ outer: patch.outline, holes: [] } as Region))
    let lawn = 0
    for (let c = 0; c < ceramic.length; c++) if (ceramic[c] > 0.1 && inland[c] > 0) lawn++
    const spacing = Math.max(0.105, Math.sqrt(lawn * CELL * CELL / 10000))
    const matrices: number[] = []
    const matrix = new THREE.Matrix4(), up = new THREE.Vector3(0, 0, 1), scale = new THREE.Vector3(), place = new THREE.Vector3()
    const tilt = new THREE.Quaternion(), turn = new THREE.Quaternion(), normal = new THREE.Vector3()
    for (let j = 0, y = bounds.minY; y < bounds.maxY; j++, y += spacing) for (let i = 0, x = bounds.minX; x < bounds.maxX; i++, x += spacing) {
      const px = x + (hash2(i, j) - 0.5) * spacing * 1.1, py = y + (hash2(i + 511, j) - 0.5) * spacing * 1.1
      const c = Math.round((py - grid.y0) / CELL) * grid.width + Math.round((px - grid.x0) / CELL)
      const room = hash2(i, j + 77)
      if (!(ceramic[c] > 0.11 + room * 0.05) || !(inland[c] > 0.0)) continue
      if (noise2(px * 1.3, py * 1.3) < room * 0.62) continue
      const n = terrain.normal(px, py)
      if (n[2] < 0.64) continue
      if (bare.some(region => regionContains(region, [px, py])) || stones.some(stone => Math.hypot(stone.at[0] - px, stone.at[1] - py) < stone.size * 0.52)) continue
      const tall = 0.04 + 0.07 * hash2(i + 3, j + 9) * (0.4 + noise2(px * 0.9 + 5, py * 0.9))
      tilt.setFromUnitVectors(up, normal.set(...n)); turn.setFromAxisAngle(up, hash2(i + 91, j) * 6.283)
      matrix.compose(place.set(px, py, terrain.height(px, py) - 0.004), tilt.multiply(turn), scale.set(0.05 + tall * 0.5, 0.05 + tall * 0.5, tall))
      matrices.push(...matrix.elements)
    }
    const mesh = new THREE.InstancedMesh(tuftGeometry(), material, matrices.length / 16)
    mesh.instanceMatrix.array.set(matrices)
    mesh.computeBoundingSphere()
    return mesh
  }

  private studioFloor(): THREE.Mesh {
    const { island, bounds, thickness } = this.terrain
    const reach = HALO + 0.3
    const grid: TerrainGrid = { x0: bounds.minX - reach, y0: bounds.minY - reach, cell: 0.2, width: Math.ceil((bounds.maxX - bounds.minX + 2 * reach) / 0.2), height: Math.ceil((bounds.maxY - bounds.minY + 2 * reach) / 0.2) }
    const gap = signedDistance(grid, [{ outer: resampleRing(island, 0.4), holes: [] }], HALO)
    const halo = new THREE.DataTexture(Uint8Array.from(gap, d => Math.round(clamp((d + 0.12) / HALO, 0, 1) * 255)), grid.width, grid.height, THREE.RedFormat, THREE.UnsignedByteType)
    halo.minFilter = halo.magFilter = THREE.LinearFilter
    halo.unpackAlignment = 1
    halo.needsUpdate = true
    this.disposables.push(halo)
    const area = new THREE.Vector4(grid.x0 - 0.1, grid.y0 - 0.1, grid.width * 0.2, grid.height * 0.2)
    const size = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * 5 + 60
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), createStudioFloorMaterial(this.background, halo, area))
    mesh.position.set((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, -thickness)
    return mesh
  }

  dispose(): void {
    for (const item of this.disposables) item.dispose()
    this.group.clear()
  }
}
