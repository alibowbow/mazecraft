import { describe, expect, it } from 'vitest'
import type { Mesh } from 'three'
import type { GardenId } from './designs'
import { gardenLayout } from './layout'
import { surfacePlan } from './physics/surface'
import { GardenLotus } from './plants'
import { regionContains } from './polygon'
import { NO_WATER, type GardenSnapshot } from './simulation'

describe.each<GardenId>(['atelier', 'cascade', 'split', 'serpentine', 'garden', 'domino'])('lotus of %s', id => {
  const layout = gardenLayout(id), plan = surfacePlan(layout), lotus = new GardenLotus(layout, plan)
  const plants = lotus.group.children as Mesh[]
  const surface = new Float32Array(plan.bed.length * 4)
  const at = (time: number, depth: number) => {
    plan.bed.forEach((bed, t) => { surface[t * 4] = depth ? bed + depth : NO_WATER; surface[t * 4 + 1] = depth })
    return { time, surface } as unknown as GardenSnapshot['garden']
  }

  it('keeps every pad and bloom clear of the walls', () => {
    expect(plants).toHaveLength(layout.design.plants.filter(plant => plant.kind === 'lotus').length)
    for (const { geometry, position } of plants) {
      const pool = layout.pools.find(({ region }) => regionContains(region, [position.x, position.y]))!
      const vertices = geometry.getAttribute('position')
      for (let i = 0; i < vertices.count; i++) expect(regionContains(pool.region, [position.x + vertices.getX(i), position.y + vertices.getY(i)])).toBe(true)
    }
  })

  it('rests on the dry bed, follows the water smoothly and is set down by a restart', () => {
    const heights = () => plants.map(plant => plant.position.z), dry = heights()
    expect(lotus.update(at(1, 0))).toBe(false)
    expect(heights()).toEqual(dry)
    let last = dry, shadows = 0
    for (let k = 1; k <= 300; k++) {
      if (lotus.update(at(1 + k / 60, 0.2))) shadows++
      heights().forEach((z, i) => { expect(z).toBeGreaterThanOrEqual(last[i]); expect(z - last[i]).toBeLessThan(0.006) })
      last = heights()
    }
    last.forEach((z, i) => expect(z - dry[i]).toBeGreaterThan(0.17))
    expect(shadows).toBeGreaterThan(10)
    expect(lotus.update(at(0, 0))).toBe(true)
    heights().forEach((z, i) => expect(z).toBeCloseTo(dry[i], 9))
  })
})
