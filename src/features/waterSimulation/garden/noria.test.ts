import { describe, expect, it } from 'vitest'
import { compileCraft, craftModule, type CraftCourse, type CraftExit } from './craft'
import { compileGarden } from './layout'
import { strikesNoria } from './mechanics'
import type { NoriaWheel } from './physics/machines'
import { PhysicsWorld, TICK } from './physics/world'

const course = (exit: CraftExit, source = 5.4): CraftCourse => ({
  version: 1, name: 'noria', source,
  modules: [craftModule('maze', { size: 'medium', seed: 3, exit, wheels: false }), craftModule('noria', { size: 'medium' })],
})

describe('a noria fed from above', () => {
  it.each(['plain', 'tipper'] as const)('is struck by the water off a %s spout, turns while it runs and stops after it', exit => {
    const built = compileCraft(course(exit))
    expect(built.issues).toEqual([])
    const layout = compileGarden(built.design!), world = new PhysicsWorld(layout), wheel = world.norias[0] as NoriaWheel, lift = layout.lifts[0]
    const run = (seconds: number, inflow: number) => { for (let k = 0; k < seconds / TICK; k++) world.step(TICK, inflow) }
    run(5, 1)
    // The water is still on its way through the maze.
    expect(wheel.speed).toBe(0)
    run(55, 1)
    expect(wheel.speed * lift.radius).toBeGreaterThan(1)
    expect(world.liftRates[0]).toBeGreaterThan(0.01)
    run(5, 1)
    const running = wheel.speed
    // The spout runs dry: nothing arrives any more, and the wheel comes to rest.
    for (const domain of world.domains) domain.grid.h.fill(0)
    run(40, 0)
    expect(wheel.speed).toBeLessThan(running * 0.05)
    expect(Math.abs(world.injected)).toBeGreaterThan(1)
  }, 60_000)

  it('knows a fall that hits its floats from one that misses', () => {
    const wheel = { center: [0, 0] as [number, number], direction: [1, 0] as [number, number], radius: 1.8, hub: 1.9, width: 0.5 }
    expect(strikesNoria(wheel, -1.5, 0, 4, 0.3, 0)).toBeGreaterThan(0)
    expect(strikesNoria(wheel, -2.6, 0, 4, 0.3, 0)).toBe(-1)
    expect(strikesNoria(wheel, -1.5, 1, 4, 0.3, 0)).toBe(-1)
    expect(strikesNoria({ ...wheel, kind: 'screw' }, -1.5, 0, 4, 0.3, 0)).toBe(-1)
  })
})
