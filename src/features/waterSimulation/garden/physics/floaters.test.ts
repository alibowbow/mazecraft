import { beforeAll, describe, expect, it } from 'vitest'
import { createGardenDesign } from '../collection'
import { compileGarden } from '../layout'
import { GardenSimulation } from '../simulation'
import { FLOATER_KINDS, loadRapier, type Rapier } from './floaters'

const grid = { rows: 8, cols: 8, activeCellCount: 64 }
let rapier: Rapier

describe('floating bodies (Rapier)', () => {
  beforeAll(async () => { rapier = await loadRapier() })

  it('float at the water surface, drift with the current and stay inside the garden', () => {
    const layout = compileGarden(createGardenDesign('atelier'))
    const simulation = new GardenSimulation(layout, grid)
    // Let the water arrive first.
    for (let t = 0; t < 40; t += 0.25) simulation.advance(0.25, 1)
    simulation.enableFloaters(rapier)
    simulation.dropFloater('duck')
    simulation.dropFloater('block')
    const start = simulation.snapshot().garden.floaters.slice()
    expect(start.length).toBe(16)
    const level = simulation.world.poolLevel(layout.source.pool)
    let lowest = Infinity
    for (let t = 0; t < 20; t += 0.1) {
      simulation.advance(0.1, 1)
      const bodies = simulation.snapshot().garden.floaters
      for (let k = 0; k < bodies.length; k += 8) lowest = Math.min(lowest, bodies[k + 2])
    }
    const end = simulation.snapshot().garden.floaters
    expect(end.length).toBe(16)
    const { bounds } = layout
    for (let k = 0; k < end.length; k += 8) {
      // Still in the garden, not sunk to the ground or thrown out.
      expect(end[k]).toBeGreaterThan(bounds.minX - 1); expect(end[k]).toBeLessThan(bounds.maxX + 1)
      expect(end[k + 1]).toBeGreaterThan(bounds.minY - 1); expect(end[k + 1]).toBeLessThan(bounds.maxY + 1)
      expect(end[k + 2]).toBeGreaterThan(0.05)
    }
    // The duck rode the water: it settled near the surface and moved with the current.
    expect(Math.abs(end[2] - (simulation.world.poolLevel(layout.source.pool)))).toBeLessThan(1.5)
    expect(Math.hypot(end[0] - start[0], end[1] - start[1])).toBeGreaterThan(0.2)
    expect(lowest).toBeGreaterThan(Math.min(level, 0) - 0.5)
    simulation.dispose()
  }, 120_000)

  // Wheels and tubes once pushed with endless force, and drag taken explicitly
  // overshot: both shot the lightest toys out of the garden.
  it.each(['atelier', 'garden'] as const)('are carried through the machinery of %s, never thrown by it', id => {
    const layout = compileGarden(createGardenDesign(id))
    const simulation = new GardenSimulation(layout, grid), { bounds } = layout
    for (let t = 0; t < 45; t += 0.25) simulation.advance(0.25, 1)
    simulation.enableFloaters(rapier)
    for (const kind of FLOATER_KINDS) simulation.dropFloater(kind)
    let before = simulation.snapshot().garden.floaters.slice(), fastest = 0
    for (let t = 0; t < 40; t += 0.1) {
      simulation.advance(0.1, 1)
      const now = simulation.snapshot().garden.floaters.slice()
      expect(now.length).toBe(before.length)
      for (let k = 0; k < now.length; k += 8) fastest = Math.max(fastest, Math.hypot(now[k] - before[k], now[k + 1] - before[k + 1], now[k + 2] - before[k + 2]) / 0.1)
      before = now
    }
    // A free fall down the tallest step is about 4.5 m/s; nothing here may beat it.
    expect(fastest).toBeLessThan(4.5)
    for (let k = 0; k < before.length; k += 8) {
      expect(before[k]).toBeGreaterThan(bounds.minX); expect(before[k]).toBeLessThan(bounds.maxX)
      expect(before[k + 1]).toBeGreaterThan(bounds.minY); expect(before[k + 1]).toBeLessThan(bounds.maxY)
    }
    simulation.dispose()
  }, 120_000)

  it('ride the seesaw and the pails down to the water, whichever way they are thrown', async () => {
    const layout = compileGarden(createGardenDesign('domino'))
    const simulation = new GardenSimulation(layout, grid), { bounds, scoops } = layout
    const stage = scoops.find(scoop => scoop.kind === 'seesaw')!, brim = layout.pools[stage.pool].brim
    for (let t = 0; t < 30; t += 0.25) simulation.advance(0.25, 1)
    simulation.enableFloaters(rapier)
    for (const kind of FLOATER_KINDS) simulation.dropFloater(kind)
    let before = simulation.snapshot().garden.floaters.slice(), fastest = 0
    for (let t = 0; t < 45; t += 0.1) {
      simulation.advance(0.1, 1)
      const now = simulation.snapshot().garden.floaters.slice()
      expect(now.length).toBe(before.length)
      for (let k = 0; k < now.length; k += 8) {
        const moved = Math.hypot(now[k] - before[k], now[k + 1] - before[k + 1], now[k + 2] - before[k + 2])
        // One that rolled off the island is set back on the seesaw at once.
        if (moved < 2) fastest = Math.max(fastest, moved / 0.1)
        expect(now[k + 2]).toBeGreaterThan(-0.6)
      }
      before = now
      if (Math.round(t * 10) % 50 === 0) await new Promise(resolve => setTimeout(resolve))
    }
    // Falling from the seesaw to the court is about 6 m/s.
    expect(fastest).toBeLessThan(6.5)
    let down = 0
    for (let k = 0; k < before.length; k += 8) {
      expect(before[k]).toBeGreaterThan(bounds.minX - 1); expect(before[k]).toBeLessThan(bounds.maxX + 1)
      expect(before[k + 1]).toBeGreaterThan(bounds.minY - 1); expect(before[k + 1]).toBeLessThan(bounds.maxY + 1)
      if (before[k + 2] < brim) down++
    }
    expect(down).toBeGreaterThanOrEqual(2)
    simulation.dispose()
  }, 120_000)
})
