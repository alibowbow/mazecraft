import { describe, expect, it } from 'vitest'
import type { GardenDesign, GardenId } from './designs'
import { compileCraft, craftTemplates } from './craft'
import { compileGarden, gardenLayout } from './layout'
import { buildTerrain, ISLAND_THICKNESS, RIM_CLEARANCE, steppingStones } from './landscape'
import { CHANNEL_BOTTOM, resample, tangents } from './geometry'
import { regionContains, type Vec2 } from './polygon'
import { TIPPER_ARM, TIPPER_RADIUS, tipperLowest } from './mechanics'

const presets: GardenId[] = ['atelier', 'cascade', 'split', 'serpentine', 'garden', 'domino']
const designs: [string, () => GardenDesign][] = [
  ...presets.map(id => [id, () => gardenLayout(id).design] as [string, () => GardenDesign]),
  ...craftTemplates().map(template => [`craft-${template.id}`, () => compileCraft(template.course).design!] as [string, () => GardenDesign]),
]
const inside = (ring: readonly Vec2[], point: Vec2) => regionContains({ outer: ring as Vec2[], holes: [] }, point)

describe.each(designs)('landscape of %s', (_, design) => {
  const layout = compileGarden(design())
  const terrain = buildTerrain(layout)
  const { height } = terrain

  it('stands every basin, channel and machine on one island', () => {
    for (const vessel of layout.vessels) for (const region of vessel.footprint) {
      for (const point of region.outer) expect(inside(terrain.island, point), vessel.spec.name).toBe(true)
    }
    expect(inside(terrain.island, layout.source.tower)).toBe(true)
    for (const edge of layout.edges) for (const [x, y] of edge.path ?? []) expect(inside(terrain.island, [x, y]), `${edge.kind} ${edge.index}`).toBe(true)
    expect(terrain.thickness).toBe(ISLAND_THICKNESS)
  })

  it('is level at the edge of the island and never dips below the lawn', () => {
    for (const [x, y] of terrain.island) expect(height(x, y)).toBe(0)
    expect(height(terrain.bounds.minX - 5, terrain.bounds.minY - 5)).toBe(0)
    let highest = 0
    for (const h of terrain.heights) { expect(h).toBeGreaterThanOrEqual(0); highest = Math.max(highest, h) }
    expect(highest).toBeLessThan(layout.height)
  })

  it('stays under every rim, with ceramic showing above it', () => {
    for (const vessel of layout.vessels) for (const region of vessel.footprint) for (const [x, y] of region.outer) {
      expect(height(x, y), vessel.spec.name).toBeLessThan(Math.max(0.02, vessel.top - RIM_CLEARANCE))
    }
  })

  it('stays under channels, spouts and pipes', () => {
    for (const edge of layout.edges) {
      if (edge.path) {
        const siphon = edge.kind === 'siphon'
        const bore = siphon ? layout.siphons[edge.siphon!].diameter * 0.35 : 0
        const half = siphon ? bore : (edge.kind === 'lift' ? layout.lifts[edge.lift!].width * 0.9 : edge.width) / 2 + 0.05
        const points = resample(edge.path, 0.1), t = tangents(points)
        points.forEach(([x, y, z], i) => {
          for (const side of [-1, 0, 1]) {
            const ground = height(x - t[i][1] * side * half, y + t[i][0] * side * half)
            expect(ground, `${edge.kind} ${edge.index}`).toBeLessThan(z - (siphon ? bore : CHANNEL_BOTTOM) - 0.08)
          }
        })
      }
      if (edge.lipStart) for (const t of [0, 0.25, 0.5, 0.75, 1]) for (const side of [-0.5, 0, 0.5]) {
        const x = edge.lipStart[0] + (edge.lipEnd![0] - edge.lipStart[0]) * t - edge.normal[1] * side * edge.width
        const y = edge.lipStart[1] + (edge.lipEnd![1] - edge.lipStart[1]) * t + edge.normal[0] * side * edge.width
        expect(height(x, y), `lip of ${edge.kind} ${edge.index}`).toBeLessThan(edge.crest - 0.2)
      }
    }
  })

  it('stays clear of wheels, screws and tipping tubes', () => {
    const ground = (centre: Vec2, direction: Vec2, along: number, across: number) =>
      height(centre[0] + direction[0] * along - direction[1] * across, centre[1] + direction[1] * along + direction[0] * across)
    const upright = (name: string, centre: Vec2, direction: Vec2, z: number, radius: number, half: number) => {
      for (let a = -1; a <= 1; a += 0.1) for (const across of [-half, 0, half]) {
        expect(ground(centre, direction, a * radius, across), name).toBeLessThan(Math.max(0.02, z - radius * Math.sqrt(Math.max(0, 1 - a * a)) - 0.05))
      }
    }
    for (const wheel of layout.wheels) upright(`wheel ${wheel.index}`, wheel.center, wheel.direction, wheel.z, wheel.radius, wheel.width / 2)
    for (const lift of layout.lifts) {
      if (lift.kind !== 'screw') { upright(`noria ${lift.index}`, lift.center, lift.direction, lift.hub, lift.radius, lift.width / 2 + 0.4); continue }
      const length = lift.length!, incline = lift.incline!
      for (let s = 0; s <= length; s += 0.2) expect(ground(lift.center, lift.direction, s * Math.cos(incline), 0), `screw ${lift.index}`)
        .toBeLessThan(Math.max(0.02, lift.hub + s * Math.sin(incline) - (lift.radius + 0.05) / Math.cos(incline) - 0.05))
    }
    for (const tipper of layout.tippers) for (const along of [-TIPPER_ARM, 0, TIPPER_ARM * 0.6]) for (const across of [-TIPPER_RADIUS, TIPPER_RADIUS]) {
      expect(ground(tipper.pivot, tipper.direction, along, across), `tipper ${tipper.index}`).toBeLessThan(Math.max(0.02, tipperLowest(tipper) - 0.05))
    }
  })

  it('never cuts an authored path off at the island\'s edge', () => {
    const { landscape } = layout.design, edgeless = { ...terrain, inland: terrain.inland.map(() => 9) }
    for (const points of landscape?.paths ?? []) {
      const alone = { ...layout, design: { ...layout.design, landscape: { ...landscape, paths: [points] } } }
      const stones = steppingStones(alone, terrain)
      expect(stones.length).toBeGreaterThan(3)
      expect(stones.length).toBe(steppingStones(alone, edgeless).length)
    }
  })

  it('finds open ground for planting', () => {
    for (const plant of layout.design.plants) {
      const [x, y] = terrain.settle(plant.at, 0.4)
      expect(inside(terrain.island, [x, y])).toBe(true)
      for (const vessel of layout.vessels) expect(vessel.footprint.some(region => inside(region.outer, [x, y])), vessel.spec.name).toBe(false)
    }
  })
})

describe('landscape options', () => {
  const base = gardenLayout('atelier').design
  it('keeps the island flat when the hill is off, and raises mounds', () => {
    const flat = buildTerrain(compileGarden({ ...base, landscape: { hill: false } }))
    expect(Math.max(...flat.heights)).toBeLessThan(0.1)
    let best = 0
    flat.heights.forEach((_, c) => { if (Math.min(flat.ceramic[c], flat.inland[c]) > Math.min(flat.ceramic[best], flat.inland[best])) best = c })
    const spot: Vec2 = [flat.grid.x0 + best % flat.grid.width * flat.grid.cell, flat.grid.y0 + Math.floor(best / flat.grid.width) * flat.grid.cell]
    const mounded = buildTerrain(compileGarden({ ...base, landscape: { hill: false, mounds: [{ at: spot, radius: 1, height: 0.4 }] } }))
    expect(mounded.height(...spot)).toBeGreaterThan(flat.height(...spot) + 0.1)
  })

  it('takes an authored outline, but never cuts a basin off it', () => {
    const layout = compileGarden({ ...base, landscape: { island: [[-3, -3], [3, -3], [3, 3], [-3, 3]] } })
    const terrain = buildTerrain(layout)
    for (const vessel of layout.vessels) for (const region of vessel.footprint) for (const point of region.outer) expect(inside(terrain.island, point)).toBe(true)
  })
})
