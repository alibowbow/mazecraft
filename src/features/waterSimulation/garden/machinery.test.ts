import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { GARDEN_IDS, createGardenDesign } from './collection'
import { compileCraft, craftTemplates, type CraftModule } from './craft'
import { pailRim, seesawRim } from './chainDevices'
import { GardenDevices, ScrewPocket, noriaPour, potTilt } from './devices'
import { openDepth, openSpeed } from './falls'
import { CHANNEL_WALL } from './geometry'
import { compileGarden, gardenLayout, type GardenLayout } from './layout'
import { TIPPER_ARM, TIPPER_RADIUS, TIPPER_REST, TIPPER_TAIL, TIPPER_TIPPED, mouthShare, tipperFrame, tipperPoint } from './mechanics'
import { PAIL, SEESAW, Tray } from './physics/chain'
import { regionContains } from './polygon'
import { NORIA_POTS, PhysicsWorld, SCREW_PITCH, TICK } from './physics/world'
import { GardenSimulation, type GardenState } from './simulation'

const G = 9.81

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

  it('swing clear of walls and islands, whatever a crafted course puts below them', () => {
    const module = (kind: CraftModule['kind'], more: Partial<CraftModule>): CraftModule => ({ id: kind, kind, turn: 'straight', exit: 'plain', size: 'medium', seed: 1, wheels: false, ...more })
    const below = (['small', 'medium', 'large'] as const).flatMap(size => [
      ...Array.from({ length: 12 }, (_, seed) => module('maze', { size, seed, turn: (['straight', 'left', 'right'] as const)[seed % 3] })),
      ...(['pond', 'terraces', 'noria', 'screw'] as const).map(kind => module(kind, { size })),
    ])
    const crafted = below.flatMap(next => {
      const { design } = compileCraft({ version: 1, name: 'tube', source: 6, modules: [module('terraces', { size: 'small', exit: 'tipper' }), next] })
      return design ? [[`${next.kind} ${next.size} ${next.seed}`, compileGarden(design)] as const] : []
    })
    expect(crafted.length).toBeGreaterThan(40)
    for (const [name, layout] of [...gardens, ...crafted]) for (const tipper of layout.tippers) {
      const { walls, top } = layout.vessels[layout.pools[tipper.pool].vessel], [dx, dy] = tipper.direction
      for (const angle of [TIPPER_REST, 0, TIPPER_TIPPED]) for (let s = -TIPPER_ARM; s <= TIPPER_TAIL; s += 0.058) for (const turn of [-1.2, -0.6, 0, 0.6, 1.2]) {
        const [x, y, z] = tipperPoint(tipper, s, angle, -TIPPER_RADIUS * Math.cos(turn)), aside = TIPPER_RADIUS * Math.sin(turn)
        if (z < top) expect(walls.some(region => regionContains(region, [x - dy * aside, y + dx * aside])), `${name}, ${s.toFixed(2)} along at ${angle}`).toBe(false)
      }
    }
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

describe('lifts', () => {
  const build = (id: 'atelier' | 'serpentine') => {
    const layout = gardenLayout(id), plain = new THREE.MeshBasicMaterial(), devices = new GardenDevices(layout, plain, plain, plain), { lifts: [lift] } = layout
    const state = structuredClone(new GardenSimulation(layout, { rows: 8, cols: 8, activeCellCount: 64 }).snapshot().garden)
    const find = <T extends THREE.Object3D>(name: string) => { const found: T[] = []; devices.group.traverse(object => { if (object.name === name) found.push(object as T) }); return found }
    const show = (angle: number, fill: number | ((k: number) => number)) => {
      state.noriaAngles[0] = angle
      for (let k = 0; k < NORIA_POTS; k++) state.noriaPots[k] = typeof fill === 'number' ? fill : fill(k)
      devices.update(state as GardenState)
      devices.group.updateMatrixWorld(true)
    }
    return { devices, lift, find, show }
  }

  it('a screw holds level water between trough, shaft and flight', () => {
    const incline = Math.PI / 6, pocket = new ScrewPocket(0.32, 0.06, SCREW_PITCH, incline)
    let last = 0
    for (let step = 1; step <= pocket.steps; step++) {
      const at = pocket.surface(step).getAttribute('position'), volume = pocket.volume(pocket.level(step))
      expect(volume).toBeGreaterThan(last)
      last = volume
      for (let i = 0; i < at.count; i++) {
        const x = at.getX(i), y = at.getY(i), z = at.getZ(i), radius = Math.hypot(y, z), flight = SCREW_PITCH * (Math.atan2(z, y) / (2 * Math.PI) + (z <= 0 || y > 0 ? 0.25 : -0.75))
        expect(x * Math.sin(incline) + z * Math.cos(incline)).toBeCloseTo(pocket.level(step), 6)
        expect(radius).toBeGreaterThan(0.06 - 1e-6)
        expect(radius).toBeLessThan(0.32 + 1e-6)
        // Below the rims of the open trough, ahead of its own flight and behind the next.
        expect(z).toBeLessThan(0.01)
        expect(x).toBeGreaterThan(flight)
        expect(x).toBeLessThan(flight + SCREW_PITCH)
      }
    }
    // Pushed to the open end, it runs out.
    expect(pocket.step(1, 0.6)).toBe(pocket.steps)
    for (let room = 0.6; room > 0; room -= 0.02) expect(pocket.step(1, room - 0.02)).toBeLessThanOrEqual(pocket.step(1, room))
    expect(pocket.step(1, 0)).toBe(0)
  })

  it('a screw turns so that its flights carry the pockets up with them', () => {
    const { find, show, devices } = build('serpentine'), [flights] = find<THREE.Mesh>('garden-screw-flights'), blade = flights.geometry.getAttribute('position'), point = new THREE.Vector3()
    const pockets = find<THREE.Mesh>('garden-screw-pocket-water')
    let before: number[] = []
    for (let angle = 20; angle < 27; angle += 0.4) {
      show(angle, 0.7)
      // Where the flights cross the bottom of the trough just now.
      const crossings: number[] = []
      for (let i = 3; i < blade.count; i += 2) {
        const [a, b] = [i - 2, i].map(k => point.fromBufferAttribute(blade, k).applyMatrix4(flights.parent!.matrix).clone())
        if (a.z < 0 && b.z < 0 && a.y * b.y <= 0) crossings.push(a.x + (b.x - a.x) * a.y / (a.y - b.y || 1))
      }
      const here = pockets.filter(({ visible }) => visible).map(({ position }) => position.x)
      expect(here.length).toBeGreaterThan(4)
      for (const x of here) expect(Math.min(...crossings.map(at => Math.abs(at - x)))).toBeLessThan(0.005)
      if (before.length) expect(Math.max(...before.slice(0, 3).map(x => Math.min(...here.map(at => Math.abs(at - x - 0.4 / (2 * Math.PI) * SCREW_PITCH)))))).toBeLessThan(1e-3)
      before = here
    }
    devices.dispose()
  })

  it('a noria carries level water up in upright pots and tips it out over its trough', () => {
    const { find, show, devices, lift } = build('atelier'), [pots] = find<THREE.InstancedMesh>('garden-noria-pots'), water = find<THREE.Mesh>('garden-noria-bucket-water')
    const wood = pots.geometry.getAttribute('position'), place = new THREE.Matrix4(), point = new THREE.Vector3()
    const trough = lift.path[0][2] - lift.hub + CHANNEL_WALL + 0.01, half = lift.width * 0.45
    // Pots, cranks and rollers swing between the wheel and the A-frame beside it.
    show(-7, 0.8)
    const outward = (mesh: THREE.Mesh) => { mesh.geometry.computeBoundingBox(); const { min, max } = mesh.geometry.boundingBox!; return Math.sign(water[0].position.y) > 0 ? max.y : -min.y }
    const row = Math.abs(water[0].position.y), fittings = find<THREE.InstancedMesh>('garden-noria-pins')[0], legs = outward(find<THREE.Mesh>('garden-noria-frame')[0]) - 0.12
    expect(row + Math.max(outward(pots), outward(fittings))).toBeLessThan(legs - 0.01)
    for (let turn = 0; turn < 1; turn += 0.125) {
      const angle = -7 - turn * Math.PI * 2 / NORIA_POTS
      show(angle, 0.8)
      for (let k = 0; k < NORIA_POTS; k++) {
        pots.getMatrixAt(k, place)
        const pin = new THREE.Vector3().setFromMatrixPosition(place), past = Math.atan2(-pin.x, pin.z)
        // Nothing of a pot reaches down to the trough's rims as it swings over them.
        for (let i = 0; i < wood.count; i++) {
          point.fromBufferAttribute(wood, i).applyMatrix4(place)
          if (Math.abs(point.x) < half + 0.05) expect(point.z < 0 || point.z > trough + 0.005).toBe(true)
        }
        const surface = water[k]
        if (Math.abs(past) > 0.3) { expect(surface.visible).toBe(true); expect(potTilt(past)).toBeLessThan(past < 0 ? 1e-9 : 0.4) }
        if (past > 0.05 && past < 0.12) expect(surface.visible).toBe(false)
        if (!surface.visible) continue
        // Its surface is level and ends at the pot's walls: a hair inside the wood, never through it, never over the lower lip.
        expect(surface.rotation.y).toBe(0)
        const back = place.clone().invert()
        for (const side of [-0.5, 0.5]) {
          point.set(surface.position.x + side * surface.scale.x, pin.y, surface.position.z).applyMatrix4(back)
          const inside = 0.0965 + (point.z + 0.1) / 0.21 * 0.0435
          expect(Math.abs(point.x)).toBeLessThan(inside + 0.02)
          expect(point.z).toBeGreaterThan(-0.12)
          expect(point.z).toBeLessThan(0.125)
          // At rest both ends stand at a wall.
          if (potTilt(past) === 0) expect(Math.abs(point.x)).toBeGreaterThan(inside)
        }
      }
      const pour = noriaPour(lift, angle), [dx, dy] = lift.direction, along = (pour.x - lift.center[0]) * dx + (pour.y - lift.center[1]) * dy
      if (pour.runs) { expect(Math.abs(along)).toBeLessThan(half); expect(pour.z).toBeGreaterThan(lift.path[0][2] + 0.1) }
    }
    devices.dispose()
  })
})

describe('pails and seesaw', () => {
  it('rock clear of the end of the chute above them', () => {
    const { scoops, edges } = gardenLayout('domino'), { size, z, at, direction: [dx, dy] } = scoops.find(({ kind }) => kind === 'seesaw')!
    const [x, y, end] = edges.find(edge => edge.kind === 'chute')!.path!.slice(-1)[0], rim = seesawRim(size)
    expect((x - at[0]) * dx + (y - at[1]) * dy).toBeCloseTo(0, 6)
    for (let angle = -0.35; angle <= 0.35; angle += 0.05) for (const [along, up] of rim.flatMap(([a, b]) => [[a, b], [-a, b]])) {
      const across = along * Math.cos(angle) + up * Math.sin(angle), high = up * Math.cos(angle) - along * Math.sin(angle)
      // The chute's floor and the roll of its nose reach 8 cm below its bed.
      if (Math.abs(across) < 0.3) expect(z + high).toBeLessThan(end - 0.08)
    }
  })

  it('have cheeks that hold the water standing over their lips while they pour', () => {
    const layout = gardenLayout('domino'), world = new PhysicsWorld(layout)
    const proud = layout.scoops.map((): number[] => []), trays = world.scoops.map(({ trays }) => trays.map(({ section, width }) => new Tray(section, width)))
    const rims = layout.scoops.map(({ kind, size }) => (kind === 'pail' ? pailRim : seesawRim)(size))
    // They end at the lips the physics pours over.
    layout.scoops.forEach(({ kind, size }, i) => {
      const lip = kind === 'pail' ? PAIL[PAIL.length - 1] : SEESAW[3], [x, z] = rims[i][rims[i].length - 1]
      expect(Math.hypot(x - lip[0] * size, z - lip[1] * size)).toBeLessThan(0.006)
    })
    while (world.time < 70) {
      for (let n = 0; n < 6; n++) world.step(TICK, 1)
      layout.scoops.forEach((_, i) => trays[i].forEach((tray, k) => {
        const { angle, trays: held } = world.scoops[i], side = held.length === 1 ? 1 : k, sign = side ? 1 : -1, cos = Math.cos(angle), sin = Math.sin(angle)
        tray.volume = held[k].volume; tray.turn(angle); tray.settle()
        const head = tray.head(side)
        if (head < 0.02) return
        const lip = tray.lips[side * 2], run = Math.max(0, (lip - tray.span()[side]) * sign)
        // The surface draws down from the level to two thirds of the head at the lip; back into the vessel's own frame.
        for (let m = 0; m <= 8; m++) {
          const x = lip - sign * run * m / 8, z = tray.lips[side * 2 + 1] + head * (2 / 3 + m / 24), along = (x * cos - z * sin) * sign, up = x * sin + z * cos
          const next = rims[i].findIndex(([at]) => at >= along)
          if (next < 1) continue
          const [a, b] = [rims[i][next - 1], rims[i][next]]
          proud[i].push(up - a[1] - (b[1] - a[1]) * (along - a[0]) / (b[0] - a[0]))
        }
      }))
    }
    for (const heights of proud) {
      heights.sort((a, b) => a - b)
      expect(heights.length).toBeGreaterThan(100)
      expect(heights[Math.floor(heights.length * 0.5)]).toBeLessThan(0)
      expect(heights[Math.floor(heights.length * 0.85)]).toBeLessThan(0.02)
    }
  })
})
