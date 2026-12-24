import { describe, expect, it } from 'vitest'
import { GARDEN_IDS, createGardenDesign } from './collection'
import { compileCraft, craftTemplates } from './craft'
import { criticalDepth } from './geometry'
import { compileGarden, type GardenLayout } from './layout'
import { TIPPER_ARM, TIPPER_RADIUS, TIPPER_REST, TIPPER_TAIL, TIPPER_TIPPED, mouthShare, tipperFrame, tipperPoint } from './mechanics'
import { PhysicsWorld, TICK } from './physics/world'

const G = 9.81
// Depth and speed of the water over an open lip, as the falls draw it (falls.ts).
const openDepth = (q: number, width: number) => Math.min(0.13, criticalDepth(q, width))
const openSpeed = (q: number, width: number) => Math.min(2.2, Math.max(0.25, q / (width * Math.max(0.01, openDepth(q, width)))))

/** Where the middle of the water off a tube's spout first touches the tube as it hangs now, or the pool's level where it misses it. */
function footOf(layout: GardenLayout, index: number, angle: number, q: number, level: number): number {
  const tipper = layout.tippers[index], { crest, lipEnd, normal, width } = layout.edges.find(edge => edge.tipper === index)!
  const z = crest + openDepth(q, width), out = openSpeed(q, width), [x, y, up] = [lipEnd![0] - tipper.pivot[0], lipEnd![1] - tipper.pivot[1], z - tipper.pivotZ]
  const forward = x * tipper.direction[0] + y * tipper.direction[1], pace = (normal[0] * tipper.direction[0] + normal[1] * tipper.direction[1]) * out
  for (let t = 0; z - G / 2 * t * t > level; t += 0.0005) {
    const ahead = forward + pace * t, above = up - G / 2 * t * t
    const along = ahead * Math.cos(angle) - above * Math.sin(angle), over = ahead * Math.sin(angle) + above * Math.cos(angle)
    if (along >= -TIPPER_ARM && along <= TIPPER_TAIL && Math.abs(over) <= TIPPER_RADIUS) return z - G / 2 * t * t
  }
  return level
}

const gardens = [...GARDEN_IDS.map(id => [id, createGardenDesign(id)] as const), ...craftTemplates().map(({ id, course }) => [`craft ${id}`, compileCraft(course).design!] as const)]
  .map(([name, design]) => [name, compileGarden(design)] as const).filter(([, layout]) => layout.tippers.length)

describe('tipping tubes', () => {
  it('places points of the tube where it is drawn: turned as one about its pivot', () => {
    const frame = { pivot: [1, 2] as [number, number], pivotZ: 3, direction: [0.6, 0.8] as [number, number] }
    for (const angle of [TIPPER_REST, 0, TIPPER_TIPPED]) for (const s of [-TIPPER_ARM, 0, TIPPER_TAIL]) for (const lift of [-0.1, 0, 0.12]) {
      const [x, y, z] = tipperPoint(frame, s, angle, lift)
      const along = (x - 1) * 0.6 + (y - 2) * 0.8, up = z - 3
      expect(along).toBeCloseTo(s * Math.cos(angle) + lift * Math.sin(angle), 12)
      expect(up).toBeCloseTo(lift * Math.cos(angle) - s * Math.sin(angle), 12)
      // A rigid tube: no point of it comes nearer to its pivot as it swings.
      expect(Math.hypot(along, up)).toBeCloseTo(Math.hypot(s, lift), 12)
    }
  })

  it('take in the layers of a sheet that pass between the rims of the mouth', () => {
    const lip: [number, number] = [0, 0], tube = tipperFrame(lip, [1, 0], 1), share = (speed: number, depth: number, angle = TIPPER_REST) => mouthShare(tube, angle, lip, 1 + depth, depth, speed)
    // A trickle and a usual sheet go in whole; of a flood only the underside does.
    expect(share(0.36, 0.02)).toBe(1)
    expect(share(0.9, 0.06)).toBe(1)
    expect(share(1.7, 0.14)).toBeGreaterThan(0.1)
    expect(share(1.7, 0.14)).toBeLessThan(0.6)
    // Swung down, the tube turns its back to the water.
    for (const speed of [0.36, 0.9, 1.7]) expect(share(speed, 0.06, TIPPER_TIPPED)).toBe(0)
  })

  it.each(gardens)('of %s keep tipping at any supply, filled only by water that is seen to fall into them', (_, layout) => {
    const spouts = layout.tippers.map((__, i) => layout.edges.find(edge => edge.tipper === i)!.index)
    // From the studio's opening supply up to the most it offers.
    for (const supply of [0.65, 1, 2.5]) {
      const world = new PhysicsWorld(layout), none = spouts.map(() => 0), caught = [...none], missed = [...none], jumps = [...none], tips = [...none]
      const last = spouts.map(() => ({ foot: NaN, angle: TIPPER_REST }))
      while (world.time < 100) {
        caught.fill(0)
        for (let k = 0; k < 4; k++) {
          const before = world.tippers.map(tube => tube.volume)
          world.step(TICK, supply)
          world.tippers.forEach((tube, i) => { caught[i] += tube.volume + tube.poured - before[i] })
        }
        world.tippers.forEach(({ angle }, i) => {
          const q = world.discharge[spouts[i]], level = world.poolLevel(layout.tippers[i].pool), foot = q > 0.002 ? footOf(layout, i, angle, q, level) : NaN
          if (caught[i] > 1e-6 && foot <= level) missed[i]++
          if (Math.abs(angle - last[i].angle) < 0.005 && Math.abs(foot - last[i].foot) > 0.15) jumps[i]++
          if (angle < 0 && last[i].angle >= 0) tips[i]++
          last[i] = { foot, angle }
        })
      }
      const where = `at ${supply} of the supply`
      expect(missed, `filled by water that falls past, ${where}`).toEqual(none)
      expect(jumps, `falls that end now here, now there, ${where}`).toEqual(none)
      expect(Math.min(...tips), `tips, ${where}`).toBeGreaterThan(4)
    }
  }, 60_000)
})
