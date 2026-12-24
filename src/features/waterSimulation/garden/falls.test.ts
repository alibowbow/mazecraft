import { describe, expect, it } from 'vitest'
import { createFallGeometry, FEET } from './fallingWater'
import { GardenFalls } from './falls'
import { gardenField } from './flowField'
import { gardenLayout } from './layout'
import { createGardenUniforms } from './materials'
import { shoreField } from './shore'
import { GardenSimulation, SCOOP_STATE, type GardenState } from './simulation'

function garden(id: 'atelier' | 'domino') {
  const layout = gardenLayout(id), uniforms = createGardenUniforms(gardenField(layout), shoreField(layout))
  const simulation = new GardenSimulation(layout, { rows: 8, cols: 8, activeCellCount: 64 })
  const falls = new GardenFalls(layout, uniforms)
  const show = (state: GardenState) => falls.update(state, true)
  const running = () => falls.streams.filter(stream => stream.mesh.visible)
  const impacts = () => uniforms.uImpacts.value.slice(0, uniforms.uImpactCount.value)
  const landing = () => impacts().reduce((sum, impact) => sum + impact.w, 0)
  return { simulation, show, running, impacts, landing, falls }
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

  it('ends at the walls of the pails and the seesaw it falls on, across its whole width', () => {
    const { simulation, show, running, falls } = garden('domino'), { scoops } = gardenLayout('domino'), near = scoops.map(() => 0)
    for (let t = 0; t < 48; t += 0.25) {
      simulation.advance(0.25, 1)
      if (t < 40) continue
      show(simulation.snapshot().garden)
      for (const { uniforms: u } of running()) {
        if (u.uHeld.value < 0.5 || u.uPoured.value.y >= 0) continue
        const { x, y, z } = u.uStart.value, way = u.uDirection.value, { x: out, y: down } = u.uLaunch.value
        const reach = u.uFallWidth.value / 2 * (1 + u.uGather.value) * 0.85
        for (let k = 0; k < FEET; k++) {
          const aside = (2 * k / (FEET - 1) - 1) * reach, foot = u.uFeet.value[k]
          scoops.forEach((scoop, i) => {
            const [dx, dy] = scoop.direction, px = x - way.y * aside - scoop.at[0], py = y + way.x * aside - scoop.at[1]
            // Its own vessel lies right behind the lip it leaves.
            if (Math.hypot(px, py) < scoop.size * 0.6 && z > scoop.z - 0.4 && z < scoop.z + 0.4) return
            const at = (t: number) => [px * dx + py * dy + (way.x * dx + way.y * dy) * out * t, z - down * t - 9.81 / 2 * t * t - scoop.z] as const
            for (let n = 1; n <= 200; n++) {
              const from = at(foot * 0.93 * (n - 1) / 200), to = at(foot * 0.93 * n / 200), t = foot * 0.93 * n / 200
              if (Math.abs((py + way.y * out * t) * dx - (px + way.x * out * t) * dy) > scoop.width / 2) continue
              near[i]++
              for (const tray of falls.trays[i]) {
                const [x0, z0, x1, z1] = tray.lips
                // Grazing the very edge of a lip counts either way.
                if (Math.min(Math.hypot(to[0] - x0, to[1] - z0), Math.hypot(to[0] - x1, to[1] - z1)) > 0.01) expect(tray.meets(...from, ...to), `scoop ${i}, part ${k}`).toBe(-1)
              }
            }
          })
        }
      }
    }
    expect(near.filter(Boolean).length).toBeGreaterThan(2)
    falls.dispose()
  }, 20_000)

  it('keeps splashing on the seesaw while that swings from one side to the other', () => {
    const { simulation, show, running, impacts, falls } = garden('domino'), layout = gardenLayout('domino'), seesaw = layout.scoops.findIndex(({ kind }) => kind === 'seesaw')
    const [x, y] = layout.edges.find(edge => edge.kind === 'chute')!.path!.slice(-1)[0], near = (at: { x: number; y: number }) => Math.hypot(at.x - x, at.y - y)
    for (let t = 0; t < 40; t += 0.25) simulation.advance(0.25, 1)
    show(simulation.snapshot().garden)
    let swings = 0, side = 0
    for (let n = 0; n < 60 * 9; n++) {
      simulation.advance(1 / 60, 1)
      const state = simulation.snapshot().garden, over = Math.sign(state.scoops[seesaw * SCOOP_STATE])
      show(state)
      const jet = running().find(({ uniforms }) => near(uniforms.uStart.value) < 1e-3)
      if (!jet?.runs) { side = 0; continue }
      if (side && over !== side) swings++
      side = over
      expect(jet.uniforms.uHeld.value, `held at ${state.time}`).toBe(1)
      expect(Math.max(...impacts().filter(impact => near(impact) < 0.5).map(({ w }) => w)), `splash at ${state.time}`).toBeGreaterThan(0.35)
    }
    expect(swings).toBeGreaterThan(2)
    falls.dispose()
  }, 20_000)

  it('stops on the rim of the wheels it drives, whose buckets let it out below', () => {
    for (const id of ['domino', 'split'] as const) {
      const layout = gardenLayout(id), falls = new GardenFalls(layout, createGardenUniforms(gardenField(layout), shoreField(layout)))
      const state = structuredClone(new GardenSimulation(layout, { rows: 8, cols: 8, activeCellCount: 64 }).snapshot().garden)
      expect(falls.wheels.length).toBeGreaterThan(0)
      for (const wheel of falls.wheels) {
        expect(Math.hypot(...wheel.direction)).toBeCloseTo(1, 6)
        state.discharge[wheel.edge] = 0.05
      }
      for (let k = 0; k < 40; k++) falls.update({ ...state, time: k * 0.05 }, false)
      const feet = falls.streams.filter(stream => stream.mesh.visible).map(({ uniforms: { uStart, uLaunch, uDirection } }) => {
        const { x: out, y: down, z: t } = uLaunch.value
        return [uStart.value.x + uDirection.value.x * out * t, uStart.value.y + uDirection.value.y * out * t, uStart.value.z - down * t - 9.81 / 2 * t * t]
      })
      for (const { center, direction: [dx, dy], z, radius } of falls.wheels) {
        const from = (p: number[]) => Math.hypot((p[0] - center[0]) * dx + (p[1] - center[1]) * dy, p[2] - z)
        expect(feet.some(p => Math.hypot(p[0] - center[0], p[1] - center[1]) < 0.5 && p[2] > z && from(p) > radius * 0.6 && from(p) < radius)).toBe(true)
        expect(feet.some(p => Math.hypot(p[0] - center[0], p[1] - center[1]) < 0.7 && p[2] < z)).toBe(true)
      }
      falls.dispose()
    }
  })

  it('keeps every stream finite while the domino garden runs', () => {
    const { simulation, show, running, falls } = garden('domino')
    let most = 0
    for (let t = 0; t < 60; t += 0.25) {
      simulation.advance(0.25, 1)
      show(simulation.snapshot().garden)
      for (const { uniforms: u } of running()) {
        const values = [...[u.uStart, u.uLaunch, u.uLip, u.uPoured, u.uDirection].flatMap(({ value }) => value.toArray()), ...u.uFeet.value]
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
