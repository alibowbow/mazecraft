import { describe, expect, it } from 'vitest'
import { circle, type GardenDesign } from '../designs'
import { compileGarden } from '../layout'
import type { Vec2 } from '../polygon'
import { PhysicsWorld, TICK } from './world'

/**
 * A round basin with thin walls: a wall across it, broken by one weir, parts
 * the upper pool from a lower one; a second wall shuts a third pool off for
 * good. `angle` turns the whole, `bend` curves the walls (m of sagitta).
 */
function partedBasin(angle: number, bend: number): GardenDesign {
  const cos = Math.cos(angle), sin = Math.sin(angle), radius = 2
  const turn = ([x, y]: Vec2): Vec2 => [x * cos - y * sin, x * sin + y * cos]
  const across = (from: number, to: number, level: number, steps = 24) => Array.from({ length: steps + 1 }, (_, k) => {
    const x = from + (to - from) * k / steps
    return turn([x, level + bend * Math.sin(x * Math.PI / 1.4)])
  })
  const reach = (level: number) => Math.sqrt(radius * radius - level * level)
  return {
    id: 'parted-basin',
    vessels: [{
      name: 'basin', floor: 0.5, wallHeight: 0.8, wallWidth: 0.2, rimWidth: 0.3,
      outline: circle(0, 0, radius),
      walls: [
        { points: across(-reach(0), -0.45, 0) }, { points: across(0.45, reach(0), 0) },
        { points: across(-reach(1.1), reach(1.1), 1.1) },
      ],
      islands: [], sills: [{ points: across(-0.45, 0.45, 0), crest: 0.3 }], spouts: [],
      floors: [{ seed: turn([0, -1]), offset: -0.2 }],
      drain: { crest: 0.1, width: 1, at: turn([0, -1.4]) },
      planters: [],
    }],
    source: { tower: turn([1.1, 2.6]), lip: turn([0.9, 0.55]), lipZ: 1.6, width: 0.3 },
    plants: [],
  }
}

describe('garden waterworks', () => {
  it('holds water behind weirs and 0.2 m walls at any angle, straight or curved', () => {
    for (const bend of [0, 0.12]) for (let degrees = 0; degrees <= 90; degrees += 7.5) {
      const world = new PhysicsWorld(compileGarden(partedBasin(degrees * Math.PI / 180 + 0.01, bend)))
      const { layout } = world, where = `${degrees} degrees, bend ${bend}`
      expect(layout.pools.length, where).toBe(3)
      const upper = layout.edges[0].a, lower = layout.edges[0].b, shut = 3 - upper - lower
      const { grid, poolOf } = world.domains[0]
      const held = (pool: number) => { let sum = 0; for (let c = 0; c < grid.count; c++) if (poolOf[c] === pool) sum += grid.h[c]; return sum * grid.dx * grid.dx }
      // Brimful to 2 mm under the crest: not a drop may find a way round it.
      for (let c = 0; c < grid.count; c++) if (poolOf[c] === upper && !grid.solid[c]) grid.h[c] = Math.max(0, layout.edges[0].crest - 0.002 - grid.bed[c])
      const full = held(upper)
      expect(full, where).toBeGreaterThan(0.02)
      for (let k = 0; k < 10 / TICK; k++) world.step(TICK, 0)
      expect(Math.abs(held(upper) / full - 1), where).toBeLessThan(1e-9)
      expect(held(lower) + held(shut), where).toBe(0)
      // Running, it all goes over the weir: 0.6 m of water beyond the thin
      // wall neither gains nor loses a drop.
      for (let c = 0; c < grid.count; c++) if (poolOf[c] === shut && !grid.solid[c]) grid.h[c] = 0.6
      const deep = held(shut)
      for (let k = 0; k < 12 / TICK; k++) world.step(TICK, 1)
      expect(held(lower), where).toBeGreaterThan(0.05)
      expect(Math.abs(held(shut) / deep - 1), where).toBeLessThan(1e-12)
      expect(world.escaped, where).toBe(0)
    }
  }, 60_000)
})
