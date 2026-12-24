import { describe, expect, it } from 'vitest'
import { createFallGeometry } from './fallingWater'
import { GardenFalls } from './falls'
import { gardenField } from './flowField'
import { gardenLayout } from './layout'
import { createGardenUniforms } from './materials'
import { shoreField } from './shore'
import { GardenSimulation, type GardenState } from './simulation'

function garden(id: 'atelier' | 'domino') {
  const layout = gardenLayout(id), uniforms = createGardenUniforms(gardenField(layout), shoreField(layout))
  const simulation = new GardenSimulation(layout, { rows: 8, cols: 8, activeCellCount: 64 })
  const falls = new GardenFalls(layout, uniforms)
  const show = (state: GardenState) => falls.update(state, true)
  const running = () => falls.streams.filter(stream => stream.mesh.visible)
  const landing = () => uniforms.uImpacts.value.slice(0, uniforms.uImpactCount.value).reduce((sum, impact) => sum + impact.w, 0)
  return { simulation, show, running, landing, falls }
}

describe('falling water', () => {
  it('is a closed skin: every edge is shared by two faces but at its ends', () => {
    const geometry = createFallGeometry(), index = geometry.index!, strays = geometry.attributes.aStray
    let bad = 0
    const seen = new Map<string, number>()
    for (let i = 0; i < index.count; i += 3) {
      if (strays.getX(index.getX(i)) > 0) continue
      for (let k = 0; k < 3; k++) {
        const a = index.getX(i + k), b = index.getX(i + (k + 1) % 3)
        const key = `${a}>${b}`
        if (seen.has(key)) bad++
        seen.set(key, 1)
      }
    }
    expect(bad).toBe(0)
    expect([...index.array].every(i => i < geometry.attributes.position.count)).toBe(true)
  })

  it('reaches the water below only after its fall, and falls on after the pour has ended', () => {
    const { simulation, show, running, landing, falls } = garden('atelier')
    const state = { ...structuredClone(simulation.snapshot().garden), sourceRate: 0, time: 10 }
    show(state)
    show({ ...state, time: 10.5 })
    expect(running()).toHaveLength(0)
    show({ ...state, time: 11, sourceRate: 0.04 })
    expect(running()).not.toHaveLength(0)
    expect(landing()).toBeCloseTo(0, 5)
    for (let t = 11.1; t < 13; t += 0.1) show({ ...state, time: t, sourceRate: 0.04 })
    const full = landing()
    expect(full).toBeGreaterThan(0.1)
    show({ ...state, time: 13.02 })
    expect(running()).not.toHaveLength(0)
    expect(landing()).toBeGreaterThan(full * 0.8)
    for (let t = 13.1; t < 15.5; t += 0.1) show({ ...state, time: t })
    expect(running()).toHaveLength(0)
    expect(landing()).toBeCloseTo(0, 5)
    // Started over, nothing is left in the air; opened later on, it has long been running.
    show({ ...state, time: 16, sourceRate: 0.04 })
    show({ ...state, time: 0 })
    expect(running()).toHaveLength(0)
    show({ ...state, time: 60, sourceRate: 0.04 })
    expect(landing()).toBeCloseTo(full, 1)
    falls.dispose()
  })

  it('keeps every stream finite while the domino garden runs', () => {
    const { simulation, show, running, falls } = garden('domino')
    let most = 0
    for (let t = 0; t < 60; t += 0.25) {
      simulation.advance(0.25, 1)
      show(simulation.snapshot().garden)
      for (const { uniforms: u } of running()) {
        const values = [u.uStart, u.uLaunch, u.uLip, u.uPoured, u.uDirection].flatMap(({ value }) => value.toArray())
        expect(values.every(Number.isFinite)).toBe(true)
        expect(u.uLaunch.value.z).toBeLessThan(1.5)
        expect(u.uGather.value).toBeGreaterThan(-0.6)
      }
      most = Math.max(most, running().length)
    }
    expect(most).toBeGreaterThan(3)
    falls.dispose()
  }, 20_000)
})
