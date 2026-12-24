import { describe, expect, it } from 'vitest'
import { compileCraft, craftTemplates } from './craft'
import { compileGarden, gardenLayout } from './layout'
import { GardenSimulation } from './simulation'
import { GardenSoundAnalyzer, hearing } from './sound'

const grid = { rows: 8, cols: 8, activeCellCount: 64 }

describe('garden sound', () => {
  it('follows the physics: silent when dry, then running water, knocks and drips', () => {
    const design = compileCraft(craftTemplates().find(template => template.id === 'terraced')!.course).design!
    const layout = compileGarden(design)
    const simulation = new GardenSimulation(layout, grid)
    const analyzer = new GardenSoundAnalyzer(layout)
    const dry = analyzer.frame(simulation.snapshot().garden)
    expect(dry.stream).toBe(0)
    expect(dry.splash).toBe(0)
    let knocks = 0, drips = 0, loudest = 0, tips = 0, tipped = false
    for (let step = 0; step < 90 * 20; step++) {
      simulation.advance(1 / 20, 1)
      const state = simulation.snapshot().garden
      const frame = analyzer.frame(state)
      knocks += frame.knocks.length; drips += frame.drips / 20
      loudest = Math.max(loudest, frame.stream, frame.splash)
      const angle = state.tipperAngles[0]
      if (angle < 0 && !tipped) tips++
      tipped = angle < 0
    }
    expect(loudest).toBeGreaterThan(0.3)
    // One knock for every time the shishi-odoshi tipped and came back.
    expect(tips).toBeGreaterThan(3)
    expect(Math.abs(knocks - tips)).toBeLessThanOrEqual(1)
    expect(drips).toBeGreaterThan(5)
  }, 120_000)

  it.each(['domino', 'garden'] as const)('starts the %s over in silence, whatever had moved before', id => {
    const layout = gardenLayout(id), simulation = new GardenSimulation(layout, grid), analyzer = new GardenSoundAnalyzer(layout)
    simulation.advance(1 / 60, 1)
    const fresh = simulation.snapshot().garden, moved = (values: Float32Array, by: number) => values.map(value => value + by)
    analyzer.frame({
      ...fresh, time: 60, tipperAngles: moved(fresh.tipperAngles, -1), siphonPrimed: moved(fresh.siphonPrimed, 1), wheelAngles: moved(fresh.wheelAngles, 9),
      noriaAngles: moved(fresh.noriaAngles, 9), gates: moved(fresh.gates, 1), tiles: moved(fresh.tiles, 1.2), scoops: moved(fresh.scoops, 1.2),
    })
    const { knocks, ticks, surges, chimes } = analyzer.frame(fresh)
    expect([...knocks, ...ticks, ...surges, ...chimes]).toEqual([])
  })

  it('fades with distance from the view, and quietens a wide view', () => {
    const near = { x: 0, y: 0, z: 1, span: 5 }
    expect(hearing(near, 0, 0, 1)).toBeCloseTo(1, 5)
    expect(hearing(near, 8, 0, 1)).toBeLessThan(0.1)
    const wide = { ...near, span: 24 }
    expect(hearing(wide, 0, 0, 1)).toBeLessThan(0.3)
  })
})
