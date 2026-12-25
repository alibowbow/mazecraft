import type { BufferGeometry } from 'three'
import { describe, expect, it } from 'vitest'
import { compileCraft, craftTemplates } from './craft'
import { GardenChannels } from './channels'
import { createGardenDesign, GARDEN_IDS } from './collection'
import { gardenField } from './flowField'
import { buildGardenSolids } from './geometry'
import { compileGarden, type GardenLayout } from './layout'
import { createGardenUniforms } from './materials'
import { surfacePlan } from './physics/surface'
import { NO_LINE, poolWaterlines, sampleShore, shoreField, SHORE_REACH, shoreVessel } from './shore'
import { transportEdges } from './simulation'
import { buildBedSurface, buildWaterSurface, MAX_LIPS, RIBBON_LAP, WATER_TUCK, waterLips } from './surfaceMesh'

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

  it.each(layouts)('carries the water of %s from its pools into its chutes without a wedge', (_, compile) => {
    const layout = compile(), channels = new GardenChannels(layout, createGardenUniforms(gardenField(layout), shoreField(layout)))
    const position = channels.mesh.geometry.getAttribute('position'), rows = channels.mesh.geometry.getAttribute('aRow'), sides = channels.mesh.geometry.getAttribute('aSide')
    const edges = transportEdges(layout)
    edges.forEach((edge, row) => {
      if (edge.kind !== 'chute') return
      const own = Array.from({ length: position.count }, (_, v) => v).filter(v => Math.floor(rows.getX(v) * edges.length) === row)
      const across = own.findIndex((v, i) => i > 0 && sides.getX(v) === -1)
      const ahead = (v: number) => (position.getX(v) - edge.lipEnd![0]) * edge.normal[0] + (position.getY(v) - edge.lipEnd![1]) * edge.normal[1]
      // It starts square to the mouth, under the end of the pool's strip, and turns away from there.
      for (const v of own.slice(0, across)) expect(ahead(v), `chute ${edge.index}`).toBeCloseTo(-RIBBON_LAP, 5)
      for (const v of own.slice(across, across * 2)) expect(Math.abs(ahead(v)), `chute ${edge.index}`).toBeLessThan(RIBBON_LAP)
      // No bend near the mouth is so tight that the water folds over its inner bank.
      for (let i = across; i < across * 8; i++) {
        const a = own[i], b = own[i + across], middle = own[Math.floor(i / across) * across + (across - 1) / 2], next = own[(Math.floor(i / across) + 1) * across + (across - 1) / 2]
        const run = (position.getX(b) - position.getX(a)) * (position.getX(next) - position.getX(middle)) + (position.getY(b) - position.getY(a)) * (position.getY(next) - position.getY(middle))
        expect(run, `chute ${edge.index}, section ${Math.floor(i / across)}`).toBeGreaterThan(0)
      }
    })
    channels.dispose()
  })

  it.each(layouts)('buries no upright face of %s in line with a spout', (_, compile) => {
    const layout = compile(), solids = buildGardenSolids(layout), position = solids.walls.getAttribute('position')
    for (const vessel of layout.vessels) for (const { at, direction, width } of [...vessel.spec.spouts, ...(vessel.spec.chutes ?? [])]) {
      const l = Math.hypot(...direction), ux = direction[0] / l, uy = direction[1] / l
      let buried = 0
      eachTriangle(solids.walls, corners => {
        const along = corners.map(v => (position.getX(v) - at[0]) * ux + (position.getY(v) - at[1]) * uy)
        const aside = corners.map(v => (position.getY(v) - at[1]) * ux - (position.getX(v) - at[0]) * uy)
        if (along.some(a => Math.abs(a) > vessel.spec.rimWidth) || aside.some(a => Math.abs(a) > width / 2 + 0.1)) return
        const deep = Math.max(...along) - Math.min(...along), skew = Math.max(...aside) - Math.min(...aside)
        if (Math.min(...corners.map(v => position.getZ(v))) < vessel.baseFloor - 0.2 && deep > 0.06 && skew < deep * 0.05) buried++
      })
      expect(buried, `${vessel.spec.name} at ${at}`).toBe(0)
    }
    for (const geometry of Object.values(solids)) geometry?.dispose()
  })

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

  it.each(layouts)('keeps the waterline of %s on the walls beside its spouts', (_, compile) => {
    const layout = compile(), { data, width, x0, y0, cell } = shoreField(layout), lips = waterLips(layout).filter(lip => lip.edge >= 0)
    let bare = 0
    for (let o = 0; o < data.length; o += 4) {
      // Texels over a pool's floor, the ones a wall's face reads its line from.
      if (!data[o + 3] || data[o] <= 0 || data[o] > 0.1 || data[o + 1] !== NO_LINE) continue
      const x = x0 + (o / 4 % width + 0.5) * cell, y = y0 + (Math.floor(o / 4 / width) + 0.5) * cell
      if (!lips.some(({ start, direction: [dx, dy], width: opening }) => (x - start[0]) * dx + (y - start[1]) * dy > 0 && Math.abs((x - start[0]) * dy - (y - start[1]) * dx) <= opening / 2)) bare++
    }
    expect(bare).toBe(0)
  })

  it.each(layouts)('draws the source water of %s and its spouts as single sheets that end as wide as they fall', (_, compile) => {
    const layout = compile(), geometry = buildWaterSurface(layout, surfacePlan(layout), shoreField(layout)), lips = waterLips(layout)
    const position = geometry.getAttribute('position'), ribbon = geometry.getAttribute('aRibbon'), rims = new Map<string, number>()
    let folded = 0
    eachTriangle(geometry, corners => {
      if (ribbon.getW(corners[0]) !== 1) return
      const [[ax, ay], [bx, by], [cx, cy]] = corners.map(v => [position.getX(v), position.getY(v)])
      if ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax) <= 0) folded++
      corners.forEach((v, i) => { const next = corners[(i + 1) % 3], key = v < next ? `${v} ${next}` : `${next} ${v}`; rims.set(key, (rims.get(key) ?? 0) + 1) })
    })
    expect(folded).toBe(0)
    // Bowl and gutter share their points: walking the one rim passes every open edge.
    const open = new Map<number, number[]>()
    for (const [key, uses] of rims) if (uses === 1) { const [a, b] = key.split(' ').map(Number); open.set(a, [...open.get(a) ?? [], b]); open.set(b, [...open.get(b) ?? [], a]) }
    const first = [...open.keys()][0], walked = new Set([first])
    for (let at: number | undefined = first; at !== undefined;) { at = open.get(at)!.find(next => !walked.has(next)); if (at !== undefined) walked.add(at) }
    expect(walked.size).toBe(open.size)
    for (let v = 0; v < position.count; v++) {
      if (ribbon.getX(v) !== 1 || !ribbon.getW(v)) continue
      const { start, direction: [dx, dy], width } = lips[ribbon.getW(v) - 1]
      expect(Math.abs((position.getY(v) - start[1]) * dx - (position.getX(v) - start[0]) * dy)).toBeLessThan(width * 0.495 + 0.0025)
    }
    geometry.dispose()
  }, 30_000)

  it('has room for every open channel, the source first', () => {
    for (const [name, compile] of layouts) {
      const layout = compile(), lips = waterLips(layout)
      expect(lips[0].edge, name).toBe(-1)
      expect(lips.length, name).toBe(1 + layout.edges.filter(edge => edge.kind === 'spout' || edge.kind === 'chute').length)
      expect(lips.length, name).toBeLessThanOrEqual(MAX_LIPS)
    }
  }, 20_000)
})
