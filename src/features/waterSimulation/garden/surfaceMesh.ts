import * as THREE from 'three'
import type { GardenLayout } from './layout'
import type { Vec2 } from './polygon'
import { sampleShore, shoreVessel, type ShoreField } from './shore'
import { NO_WATER, type SurfacePlan } from './physics/surface'

/** Spouts and chutes the water shader can carry over their lips at once. */
export const MAX_LIPS = 32
/** Beds and water run on this far under the wall faces so an edge never gapes (m). */
const BED_TUCK = 0.07
export const WATER_TUCK = 0.045
/** Finest useful spacing of the mesh over the simulation's cells (m). */
const MESH_STEP = 0.055
/** Water starts this far back under the water it carries on: their ripples differ by a hair, and a crack would show (m). */
export const RIBBON_LAP = 0.03

/** Water carried from a pool, or from the source, over an open channel to its lip. */
export interface WaterLip {
  /** Edge that carries it; -1 for the source. */
  edge: number
  /** Vessel it leaves; -1 for the source. */
  vessel: number
  start: Vec2
  direction: Vec2
  length: number
  width: number
  crest: number
}

/** Every open channel between a pool and a fall (or a chute), in a fixed order. */
export function waterLips(layout: GardenLayout): WaterLip[] {
  const { source } = layout
  const start: Vec2 = [source.tower[0] + source.direction[0] * 0.24, source.tower[1] + source.direction[1] * 0.24]
  const lips: WaterLip[] = [{
    edge: -1, vessel: -1, start, direction: source.direction,
    length: Math.hypot(source.lip[0] - start[0], source.lip[1] - start[1]), width: source.width, crest: source.lipZ,
  }]
  for (const edge of layout.edges) {
    if (edge.kind !== 'spout' && edge.kind !== 'chute') continue
    const from = edge.lipStart!, to = edge.lipEnd!
    lips.push({
      edge: edge.index, vessel: layout.pools[edge.a].vessel, start: from, direction: edge.normal,
      length: Math.hypot(to[0] - from[0], to[1] - from[1]), width: edge.width, crest: edge.crest,
    })
  }
  return lips.slice(0, MAX_LIPS)
}

/** Cubic B-spline weights of the four texels around a fractional position. */
const spline = (f: number): [number, number, number, number] => {
  const g = 1 - f
  return [g * g * g / 6, (3 * f * f * f - 6 * f * f + 4) / 6, (3 * g * g * g - 6 * g * g + 4) / 6, f * f * f / 6]
}

/** Smooth bed height at a point, from the vessel's own texels only: a neighbour's spout may cross above. */
function bedHeight(plan: SurfacePlan, x: number, y: number, vessel: number, fallback: number): number {
  const { grid, texelVessel, bed } = plan
  const u = (x - grid.x0) / grid.cell - 0.5, v = (y - grid.y0) / grid.cell - 0.5
  const i0 = Math.floor(u), j0 = Math.floor(v), wx = spline(u - i0), wy = spline(v - j0)
  let sum = 0, total = 0
  for (let dj = -1; dj <= 2; dj++) for (let di = -1; di <= 2; di++) {
    const i = i0 + di, j = j0 + dj
    if (i < 0 || j < 0 || i >= grid.width || j >= grid.height) continue
    const t = j * grid.width + i, w = wx[di + 1] * wy[dj + 1]
    if (texelVessel[t] === vessel && bed[t] > NO_WATER + 1) { sum += bed[t] * w; total += w }
  }
  if (total > 1e-3) return sum / total
  // Deeper under a wall: carry the nearest floor on.
  let nearest = Infinity, height = fallback
  for (let j = Math.max(0, j0 - 3); j <= Math.min(grid.height - 1, j0 + 4); j++) for (let i = Math.max(0, i0 - 3); i <= Math.min(grid.width - 1, i0 + 4); i++) {
    const t = j * grid.width + i, d = (i - u) ** 2 + (j - v) ** 2
    if (d < nearest && texelVessel[t] === vessel && bed[t] > NO_WATER + 1) { nearest = d; height = bed[t] }
  }
  return height
}

interface Sheet { positions: number[]; index: number[]; owners: number[] }

/**
 * One height field per vessel over exactly its open floor: a fine lattice cut
 * to the wall faces, so neither beds nor water keep the simulation's steps.
 */
function floorSheets(layout: GardenLayout, plan: SurfacePlan, shore: ShoreField, tuck: number): Sheet {
  const { grid, texelVessel } = plan
  const n = Math.max(1, Math.ceil(grid.cell / MESH_STEP - 0.01)), step = grid.cell / n
  const sheet: Sheet = { positions: [], index: [], owners: [] }
  layout.vessels.forEach((vessel, v) => {
    let i0 = Infinity, i1 = -Infinity, j0 = Infinity, j1 = -Infinity
    for (let t = 0; t < texelVessel.length; t++) if (texelVessel[t] === v) {
      const i = t % grid.width, j = (t - i) / grid.width
      i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j)
    }
    if (i0 > i1) return
    i0 -= 2; j0 -= 2; i1 += 3; j1 += 3
    const columns = (i1 - i0) * n + 1, corners = new Map<number, number>()
    const at = (ci: number, cj: number): [number, number] => [grid.x0 + i0 * grid.cell + ci * step, grid.y0 + j0 * grid.cell + cj * step]
    const inside = (ci: number, cj: number) => {
      const [x, y] = at(ci, cj)
      return sampleShore(shore, x, y, 0) > -tuck && sampleShore(shore, x, y, 2) > -tuck
    }
    const vertex = (ci: number, cj: number) => {
      const key = cj * columns + ci
      let id = corners.get(key)
      if (id !== undefined) return id
      const [x, y] = at(ci, cj)
      id = sheet.positions.length / 3
      sheet.positions.push(x, y, bedHeight(plan, x, y, v, vessel.baseFloor))
      sheet.owners.push(v + 1)
      corners.set(key, id)
      return id
    }
    for (let cj = 0; cj < (j1 - j0) * n; cj++) for (let ci = 0; ci < (i1 - i0) * n; ci++) {
      const [cx, cy] = at(ci + 0.5, cj + 0.5)
      if (shoreVessel(shore, cx, cy) !== v) continue
      if (!inside(ci, cj) && !inside(ci + 1, cj) && !inside(ci, cj + 1) && !inside(ci + 1, cj + 1)) continue
      const a = vertex(ci, cj), b = vertex(ci + 1, cj), c = vertex(ci + 1, cj + 1), d = vertex(ci, cj + 1)
      // Alternate the diagonal: no grain runs through the sheet.
      if ((ci + cj) % 2) sheet.index.push(a, b, d, b, c, d)
      else sheet.index.push(a, b, c, a, c, d)
    }
  })
  return sheet
}

/** The glazed beds, following the rill slopes and step crests the water runs over. */
export function buildBedSurface(layout: GardenLayout, plan: SurfacePlan, shore: ShoreField): THREE.BufferGeometry {
  const sheet = floorSheets(layout, plan, shore, BED_TUCK)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(sheet.positions, 3))
  geometry.setAttribute('aVessel', new THREE.Float32BufferAttribute(sheet.owners, 1))
  geometry.setIndex(sheet.index)
  geometry.computeVertexNormals()
  return geometry
}

/**
 * The water: the same sheet over every pool, continued by a ribbon along each
 * spout. The shader stands it the simulated depth above the bed. Per vertex,
 * `aRibbon` holds run (0–1), side (-1–1), half width and lip + 1 (0 on pools),
 * and `aRoot` where that strand of the ribbon leaves its pool, with its heading.
 */
export function buildWaterSurface(layout: GardenLayout, plan: SurfacePlan, shore: ShoreField): THREE.BufferGeometry {
  const { positions, index, owners } = floorSheets(layout, plan, shore, WATER_TUCK + 0.02)
  const ribbon = new Array<number>(positions.length / 3 * 4).fill(0), root = new Array<number>(positions.length / 3 * 4).fill(0)
  const across = 10
  waterLips(layout).forEach((lip, k) => {
    const along = Math.max(6, Math.ceil(lip.length / MESH_STEP)), half = lip.width / 2 + 0.015
    const [dx, dy] = lip.direction, base = positions.length / 3
    for (let i = 0; i <= along; i++) for (let j = 0; j <= across; j++) {
      const s = i / along, side = j / across * 2 - 1
      const rx = lip.start[0] - dy * side * half, ry = lip.start[1] + dx * side * half
      // From the pool's own bed up to the crest, in step with the shader's draw-down: no ledge at the mouth.
      const t = Math.min(1, s / 0.85), draw = t * t * (3 - 2 * t)
      const bed = lip.vessel < 0 ? lip.crest : bedHeight(plan, rx, ry, lip.vessel, lip.crest)
      const run = i || lip.vessel < 0 ? lip.length * s : -RIBBON_LAP
      positions.push(rx + dx * run, ry + dy * run, bed + (lip.crest - bed) * draw)
      owners.push(lip.vessel + 1)
      ribbon.push(s, side, half, k + 1)
      root.push(rx, ry, dx, dy)
      if (i < along && j < across) {
        const a = base + i * (across + 1) + j, b = a + across + 1
        index.push(a, b, a + 1, a + 1, b, b + 1)
      }
    }
  })
  const count = positions.length / 3
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(count * 3).map((_, i) => i % 3 === 2 ? 1 : 0), 3))
  geometry.setAttribute('aVessel', new THREE.Float32BufferAttribute(owners, 1))
  geometry.setAttribute('aRibbon', new THREE.Float32BufferAttribute(ribbon, 4))
  geometry.setAttribute('aRoot', new THREE.Float32BufferAttribute(root, 4))
  geometry.setIndex(index)
  return geometry
}
