import type { GardenLayout } from './layout'
import { gardenField } from './flowField'
import { criticalDepth } from './geometry'
import { rasterize, regionContains, type Region, type Vec2 } from './polygon'

/** Supply the waterlines are drawn for (m³/s): the garden's 1× inflow. */
const DESIGN_FLOW = 0.04
/** Distances to the walls are exact up to here (m); farther texels saturate. */
export const SHORE_REACH = 0.5
/** Waterline of texels that hold no water (outside a basin). */
export const NO_LINE = -100

/**
 * The exact shoreline of every basin as a filterable plan texture, on the
 * same texels as the garden field. The simulation knows the water in cells of
 * a decimetre or more; this is where its edge really lies against the glaze.
 */
export interface ShoreField {
  /**
   * RGBA per texel: signed distance to the nearest wall face (m, positive over
   * the basin's floor, negative in and beyond its walls), height of the pool's waterline, distance to the start of the
   * nearest spout or chute (positive in the pool), owning vessel + 1.
   */
  data: Float32Array
  width: number
  height: number
  x0: number
  y0: number
  cell: number
}

/** The level each pool stands at while the garden runs at its design flow. */
export function poolWaterlines(layout: GardenLayout): Float64Array {
  return Float64Array.from(layout.pools, pool => {
    const top = layout.vessels[pool.vessel].top
    let line = Infinity
    for (const edge of layout.edges) {
      if (edge.a !== pool.index) continue
      // A siphon's basin fills to its trigger, a noria's sump stands low, and
      // everything else runs over its lowest crest with the head it needs.
      const level = edge.kind === 'siphon' ? edge.trigger!
        : edge.kind === 'lift' ? pool.floor + 0.12
          : edge.kind === 'drain' ? edge.crest + 0.03
            : edge.crest + Math.min(0.11, criticalDepth(DESIGN_FLOW, edge.width))
      line = Math.min(line, level)
    }
    if (!Number.isFinite(line)) line = pool.floor + 0.12
    return Math.max(pool.floor + 0.06, Math.min(line, top - 0.2))
  })
}

const segmentsOf = (regions: readonly Region[]) => regions.flatMap(region => [region.outer, ...region.holes].flatMap(ring =>
  ring.map((point, i) => [ring[(i + ring.length - 1) % ring.length], point] as [Vec2, Vec2])))

export function shoreField(layout: GardenLayout): ShoreField {
  const field = gardenField(layout)
  const { width, height, cell, bounds: [x0, y0] } = field
  const grid = { x0, y0, cell, width, height }
  const count = width * height
  const data = new Float32Array(count * 4)
  const lines = poolWaterlines(layout)
  for (let t = 0; t < count; t++) {
    const pool = field.data[t * 4 + 3] - 1
    data[t * 4] = pool >= 0 ? SHORE_REACH : -SHORE_REACH
    data[t * 4 + 1] = NO_LINE
    data[t * 4 + 2] = SHORE_REACH
    data[t * 4 + 3] = pool >= 0 ? layout.pools[pool].vessel + 1 : 0
  }
  layout.vessels.forEach((vessel, v) => {
    // Distance to the faces inside the rim, written only around each segment.
    for (const [[ax, ay], [bx, by]] of segmentsOf(vessel.walls)) {
      const middle: Vec2 = [(ax + bx) / 2, (ay + by) / 2]
      if (!vessel.interior.some(region => regionContains(region, middle))) continue
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - SHORE_REACH - x0) / cell)), i1 = Math.min(width - 1, Math.ceil((Math.max(ax, bx) + SHORE_REACH - x0) / cell))
      const j0 = Math.max(0, Math.floor((Math.min(ay, by) - SHORE_REACH - y0) / cell)), j1 = Math.min(height - 1, Math.ceil((Math.max(ay, by) + SHORE_REACH - y0) / cell))
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const o = (j * width + i) * 4
        if (data[o + 3] !== v + 1) continue
        const px = x0 + (i + 0.5) * cell - ax, py = y0 + (j + 0.5) * cell - ay
        const s = Math.max(0, Math.min(1, (px * dx + py * dy) / l2))
        const d = Math.hypot(px - dx * s, py - dy * s)
        if (d < data[o]) data[o] = d
      }
    }
    const open = new Uint8Array(count)
    for (const region of vessel.interior) rasterize(region, grid, t => { open[t] = 1 })
    for (const region of vessel.walls) rasterize(region, grid, t => { open[t] = 0 })
    for (let t = 0; t < count; t++) if (data[t * 4 + 3] === v + 1 && !open[t]) data[t * 4] *= -1
    // The waterline holds inside the rim only: outer faces stay plain.
    for (const region of vessel.interior) rasterize(region, grid, t => {
      if (data[t * 4 + 3] === v + 1) data[t * 4 + 1] = lines[field.data[t * 4 + 3] - 1]
    })
  })
  // Spouts and chutes take the water over where they enter the rim.
  for (const edge of layout.edges) {
    if (edge.kind !== 'spout' && edge.kind !== 'chute') continue
    const v = layout.pools[edge.a].vessel, rim = layout.vessels[v].spec.rimWidth
    const [ax, ay] = edge.lipStart!, [nx, ny] = edge.normal, reach = edge.width / 2 + 0.3
    const r = Math.ceil((rim + SHORE_REACH + reach) / cell)
    const ci = Math.floor((ax - x0) / cell), cj = Math.floor((ay - y0) / cell)
    for (let j = Math.max(0, cj - r); j <= Math.min(height - 1, cj + r); j++) for (let i = Math.max(0, ci - r); i <= Math.min(width - 1, ci + r); i++) {
      const o = (j * width + i) * 4
      if (data[o + 3] !== v + 1) continue
      const px = x0 + (i + 0.5) * cell - ax, py = y0 + (j + 0.5) * cell - ay
      const along = px * nx + py * ny, across = Math.abs(px * ny - py * nx)
      if (across > reach || along < -SHORE_REACH || along > rim * 1.5) continue
      // Beside the opening a wall may run on at a slant: that is still the pool's.
      if (along > 0 && across > edge.width / 2 && data[o] > 0) continue
      data[o + 2] = Math.min(data[o + 2], -along)
      if (along > 0) data[o + 1] = NO_LINE
    }
  }
  return { data, width, height, x0, y0, cell }
}

/** Bilinear sample of one channel at a world point. */
export function sampleShore(shore: ShoreField, x: number, y: number, channel: number): number {
  const u = (x - shore.x0) / shore.cell - 0.5, v = (y - shore.y0) / shore.cell - 0.5
  const i = Math.max(0, Math.min(shore.width - 2, Math.floor(u))), j = Math.max(0, Math.min(shore.height - 2, Math.floor(v)))
  const fu = Math.max(0, Math.min(1, u - i)), fv = Math.max(0, Math.min(1, v - j))
  const at = (di: number, dj: number) => shore.data[((j + dj) * shore.width + i + di) * 4 + channel]
  return (at(0, 0) * (1 - fu) + at(1, 0) * fu) * (1 - fv) + (at(0, 1) * (1 - fu) + at(1, 1) * fu) * fv
}

/** Owning vessel at a world point, or -1. */
export function shoreVessel(shore: ShoreField, x: number, y: number): number {
  const i = Math.floor((x - shore.x0) / shore.cell), j = Math.floor((y - shore.y0) / shore.cell)
  return i < 0 || j < 0 || i >= shore.width || j >= shore.height ? -1 : shore.data[(j * shore.width + i) * 4 + 3] - 1
}
