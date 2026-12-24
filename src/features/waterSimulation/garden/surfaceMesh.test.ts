import type { BufferGeometry } from 'three'
import { describe, expect, it } from 'vitest'
import { compileCraft, craftTemplates } from './craft'
import { createGardenDesign, GARDEN_IDS } from './collection'
import { compileGarden, type GardenLayout } from './layout'
import { surfacePlan } from './physics/surface'
import { NO_LINE, poolWaterlines, sampleShore, shoreField, SHORE_REACH, shoreVessel } from './shore'
import { buildBedSurface, buildWaterSurface, MAX_LIPS, WATER_TUCK, waterLips } from './surfaceMesh'

const layouts: [string, () => GardenLayout][] = [
  ...GARDEN_IDS.map(id => [id, () => compileGarden(createGardenDesign(id))] as [string, () => GardenLayout]),
  ...craftTemplates().map(template => [`craft ${template.id}`, () => compileGarden(compileCraft(template.course).design!)] as [string, () => GardenLayout]),
]

/** Every triangle's corners, checked for finite numbers on the way. */
function eachTriangle(geometry: BufferGeometry, visit: (corners: number[]) => void): void {
  const index = geometry.getIndex()!
  for (let i = 0; i < index.count; i += 3) visit([index.getX(i), index.getX(i + 1), index.getX(i + 2)])
}

describe('garden shoreline and water surface', () => {
  it.each(layouts)('draws the water of %s inside its walls and over its floors', (_, compile) => {
    const layout = compile(), plan = surfacePlan(layout), shore = shoreField(layout)
    const lines = poolWaterlines(layout)
    layout.pools.forEach((pool, i) => {
      expect(lines[i], `waterline of pool ${i}`).toBeGreaterThan(pool.floor)
      expect(lines[i], `waterline of pool ${i}`).toBeLessThan(layout.vessels[pool.vessel].top)
    })
    // The distance to the walls is positive over water, and never beyond its reach.
    const { grid, texelVessel } = plan
    let over = 0, open = 0
    for (let t = 0; t < texelVessel.length; t++) {
      if (texelVessel[t] < 0) continue
      const x = grid.x0 + (t % grid.width + 0.5) * grid.cell, y = grid.y0 + (Math.floor(t / grid.width) + 0.5) * grid.cell
      if (sampleShore(shore, x, y, 2) < 0 || shoreVessel(shore, x, y) !== texelVessel[t]) continue
      const distance = sampleShore(shore, x, y, 0)
      expect(Math.abs(distance)).toBeLessThanOrEqual(SHORE_REACH + 1e-6)
      open++
      if (distance > -0.15) over++
    }
    expect(open).toBeGreaterThan(100)
    expect(over / open).toBeGreaterThan(0.98)

    for (const geometry of [buildBedSurface(layout, plan, shore), buildWaterSurface(layout, plan, shore)]) {
      const position = geometry.getAttribute('position'), owner = geometry.getAttribute('aVessel'), ribbon = geometry.getAttribute('aRibbon')
      expect(position.array.every(Number.isFinite)).toBe(true)
      let steepest = 0, stray = 0
      eachTriangle(geometry, corners => {
        if (ribbon && ribbon.getW(corners[0]) > 0) return
        const xs = corners.map(v => position.getX(v)), ys = corners.map(v => position.getY(v)), zs = corners.map(v => position.getZ(v))
        steepest = Math.max(steepest, Math.max(...zs) - Math.min(...zs))
        // A triangle hangs under the wall faces by no more than its tuck and its own size.
        const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
        // (At a spout's mouth the jambs end, and the distance to them with them.)
        const x = (xs[0] + xs[1] + xs[2]) / 3, y = (ys[0] + ys[1] + ys[2]) / 3
        if (sampleShore(shore, x, y, 2) > size && sampleShore(shore, x, y, 0) < -WATER_TUCK * 2 - size * 1.5) stray++
        expect(new Set(corners.map(v => owner.getX(v))).size).toBe(1)
      })
      expect(stray).toBe(0)
      // Steps in the bed are weir crests; no sheet falls from one basin to another.
      expect(steepest).toBeLessThan(0.45)
      geometry.dispose()
    }
  }, 30_000)

  it.each(layouts)('lets the spouts of %s leave their pools without a step', (_, compile) => {
    const layout = compile(), plan = surfacePlan(layout), shore = shoreField(layout), lips = waterLips(layout)
    const geometry = buildWaterSurface(layout, plan, shore)
    const position = geometry.getAttribute('position'), owner = geometry.getAttribute('aVessel'), ribbon = geometry.getAttribute('aRibbon')
    const sheet: [number, number, number, number][] = []
    for (let v = 0; v < position.count; v++) if (!ribbon.getW(v)) sheet.push([position.getX(v), position.getY(v), position.getZ(v), owner.getX(v)])
    for (let v = 0; v < position.count; v++) {
      if (!ribbon.getW(v)) continue
      const lip = lips[ribbon.getW(v) - 1], x = position.getX(v), y = position.getY(v)
      if (ribbon.getX(v) === 1 || lip.vessel < 0) expect(position.getZ(v)).toBeCloseTo(lip.crest, 5)
      else if (ribbon.getX(v) === 0) {
        // The pool's sheet around the root strand stands on the same bed.
        const near = sheet.filter(([sx, sy, , vessel]) => vessel === lip.vessel + 1 && Math.hypot(sx - x, sy - y) < 0.06).map(corner => corner[2])
        expect(near.length).toBeGreaterThan(0)
        expect(position.getZ(v)).toBeGreaterThan(Math.min(...near) - 0.005)
        expect(position.getZ(v)).toBeLessThan(Math.max(...near) + 0.005)
      }
    }
    geometry.dispose()
  }, 30_000)

  it('keeps the waterline band off outer faces and out of the spouts', () => {
    const layout = compileGarden(createGardenDesign('cascade')), shore = shoreField(layout)
    const { data, width, height } = shore
    expect(data[1]).toBe(NO_LINE)
    expect(data[(width * height - 1) * 4 + 1]).toBe(NO_LINE)
    for (const lip of waterLips(layout)) {
      if (lip.edge < 0) continue
      const through = layout.vessels[lip.vessel].spec.rimWidth * 0.5
      const x = lip.start[0] + lip.direction[0] * through, y = lip.start[1] + lip.direction[1] * through
      expect(sampleShore(shore, x, y, 1)).toBeLessThan(0)
    }
  })

  it('has room for every open channel, the source first', () => {
    for (const [name, compile] of layouts) {
      const layout = compile(), lips = waterLips(layout)
      expect(lips[0].edge, name).toBe(-1)
      expect(lips.length, name).toBe(1 + layout.edges.filter(edge => edge.kind === 'spout' || edge.kind === 'chute').length)
      expect(lips.length, name).toBeLessThanOrEqual(MAX_LIPS)
    }
  }, 20_000)
})
