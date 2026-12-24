import { describe, expect, it } from 'vitest'
import { gardenLayout } from '../layout'
import { GateBody, pailShape, ScoopBody, seesawShape, TileRow, Tray } from './chain'
import { OpenChannel } from './channel'
import { PhysicsWorld, TICK } from './world'

const G = 9.81, RHO = 1000

describe('water in a tilted vessel', () => {
  it('stands level at the height that holds its volume', () => {
    // A square trough one metre wide, on edge: volume of the wedge is the square of its height.
    const tray = new Tray([[-0.5, 1], [-0.5, 0], [0.5, 0], [0.5, 1]], 1)
    tray.turn(0); tray.volume = 0.3
    const centre = tray.settle()
    expect(tray.level).toBeCloseTo(0.3, 6)
    expect(centre.x).toBeCloseTo(0, 6); expect(centre.z).toBeCloseTo(0.15, 6)
    tray.turn(Math.PI / 4); tray.volume = 0.04
    tray.settle()
    // Its lowest corner, (0.5, 0), hangs at −0.5·sin 45°.
    expect(tray.level).toBeCloseTo(-0.5 * Math.SQRT1_2 + 0.2, 5)
    expect(tray.span()[1] - tray.span()[0]).toBeCloseTo(0.4, 5)
  })

  it('is met at its surface, its bare floor, or not at all past its lips', () => {
    const tray = new Tray([[-0.5, 1], [-0.5, 0], [0.5, 0], [0.5, 1]], 1)
    tray.turn(0); tray.volume = 0; tray.settle()
    expect(tray.top(0.2)).toBeCloseTo(0, 6)
    tray.volume = 0.3; tray.settle()
    expect(tray.top(0.2)).toBeCloseTo(0.3, 6)
    expect(tray.top(0.6)).toBe(-Infinity)
    // On edge, the wedge of water leaves the upper end of the floor dry.
    tray.turn(Math.PI / 4); tray.volume = 0.04; tray.settle()
    expect(tray.top(-0.3)).toBeCloseTo(0.3, 6)
    expect(tray.top(0.35)).toBeCloseTo(tray.level, 6)
  })

  it('stops what crosses its thin walls, however steep they stand, and what drops on to its water', () => {
    const tray = new Tray([[-0.5, 1], [-0.5, 0], [0.5, 0], [0.5, 1]], 1)
    tray.turn(0); tray.volume = 0.3; tray.settle()
    expect(tray.meets(-0.7, 0.8, -0.3, 0.6)).toBeCloseTo(0.5, 6)
    expect(tray.meets(0, 0.5, 0, 0.1)).toBeCloseTo(0.5, 6)
    // Over the wall it goes on to the water behind it; past the lips it meets nothing.
    expect(tray.meets(-0.7, 1.2, -0.3, 1.1)).toBe(-1)
    expect(tray.meets(0.6, 0.8, 0.7, 0.1)).toBe(-1)
    tray.volume = 0; tray.settle()
    expect(tray.meets(0, 0.5, 0, 0.1)).toBe(-1)
    expect(tray.meets(0, 0.5, 0, -0.5)).toBeCloseTo(0.5, 6)
  })

  it('never holds more than reaches its lower lip for long', () => {
    const tray = new Tray([[-0.2, 0.3], [-0.2, 0], [0.2, 0], [0.2, 0.2]], 0.5)
    tray.turn(0)
    const brim = tray.brimful()
    expect(brim).toBeCloseTo(0.04, 6)
    tray.volume = 0.05
    for (let k = 0; k < 400; k++) { tray.turn(0); tray.settle(); tray.pour(0.01) }
    expect(tray.volume).toBeGreaterThan(brim - 1e-9)
    expect(tray.volume).toBeLessThan(brim + 0.002)
    expect(tray.poured[1]).toBeCloseTo(0.05 - tray.volume, 9)
    expect(tray.poured[0]).toBe(0)
  })
})

describe('tipping vessels', () => {
  it('a pail waits level until its load outweighs the tail, tips, empties and rights itself', () => {
    const pail = new ScoopBody(pailShape(0.8, 0.75)), tray = pail.trays[0], dt = 1 / 120
    tray.turn(0)
    const light = tray.brimful() * 0.6
    tray.volume = light
    for (let k = 0; k < 240; k++) pail.step(dt)
    expect(pail.angle).toBe(0)
    expect(tray.volume).toBeCloseTo(light, 9)
    tray.volume = tray.brimful() * 0.95
    const before = tray.volume
    let out = 0, furthest = 0, righted = -1
    for (let k = 0; k < 600; k++) {
      pail.step(dt)
      out += tray.poured[0] + tray.poured[1]
      furthest = Math.max(furthest, pail.angle)
      if (furthest > 1 && righted < 0 && pail.angle < 0.02) righted = k * dt
    }
    expect(furthest).toBeCloseTo(pail.shape.forth, 5)
    expect(righted).toBeGreaterThan(0.4)
    expect(righted).toBeLessThan(3)
    expect(out + tray.volume).toBeCloseTo(before, 9)
    expect(tray.volume).toBeLessThan(before * 0.12)
  })

  it('gains no energy: a pail with still water comes to rest', () => {
    const pail = new ScoopBody(pailShape(0.8, 0.75))
    pail.angle = 0.9
    for (let k = 0; k < 1200; k++) pail.step(1 / 120)
    expect(pail.angle).toBe(0)
    expect(pail.speed).toBe(0)
  })

  it('a seesaw throws each load to the side that has just filled', () => {
    const seesaw = new ScoopBody(seesawShape(0.95, 0.86)), dt = 1 / 120, thrown = [0, 0]
    let turns = 0, side = Math.sign(seesaw.angle), poured = 0
    for (let k = 0; k < 120 * 20; k++) {
      // The stream falls to one side of the divider or the other.
      seesaw.trays[seesaw.angle < 0 ? 1 : 0].volume += 0.05 * dt
      seesaw.step(dt)
      thrown[0] += seesaw.trays[0].poured[0]; thrown[1] += seesaw.trays[1].poured[1]
      poured += seesaw.trays[0].poured[1] + seesaw.trays[1].poured[0]
      if (Math.sign(seesaw.angle) !== side && Math.abs(seesaw.angle) > 0.3) { side = Math.sign(seesaw.angle); turns++ }
    }
    expect(turns).toBeGreaterThanOrEqual(6)
    expect(poured).toBe(0)
    expect(thrown[0]).toBeGreaterThan(0.25); expect(thrown[1]).toBeGreaterThan(0.25)
    expect(thrown[0] + thrown[1] + seesaw.held()).toBeCloseTo(20 * 0.05, 6)
  })
})

describe('the bucket-hauled sluice', () => {
  const shape = { width: 0.44, blade: 0.25, travel: 0.13, bladeMass: 15, bucketMass: 4, radius: 0.17, depth: 0.27, leak: 0.0011 }

  it('stays shut until the bucket outweighs the blade and the grip of the water on it', () => {
    const gate = new GateBody(shape), head = 0.25
    const press = 0.5 * RHO * G * shape.width * head * head
    const needed = (shape.bladeMass - shape.bucketMass + 0.42 * press / G) / RHO
    gate.volume = needed * 0.98
    gate.step(1 / 120, head)
    expect(gate.lift).toBe(0)
    gate.volume = needed * 1.03
    for (let k = 0; k < 60; k++) gate.step(1 / 120, head)
    expect(gate.lift).toBeGreaterThan(0.05)
  })

  it('floods in pulses: fills, hauls itself up, drains and drops again', () => {
    const gate = new GateBody(shape), area = 2.4, dt = 1 / 120, changes: number[] = []
    let head = 0, open = false, taken = 0
    for (let k = 0; k < 120 * 90; k++) {
      head += 0.026 * dt / area
      const under = gate.under(head) * shape.width * dt, over = gate.over(head) * shape.width * dt
      head -= (under + over) / area
      taken += over - gate.fill(over)
      gate.step(dt, head); taken -= gate.leaked
      if ((gate.lift > shape.travel / 2) !== open) { open = !open; changes.push(k * dt) }
    }
    expect(changes.length).toBeGreaterThanOrEqual(5)
    const [first, , second] = changes
    expect(second - first).toBeGreaterThan(12); expect(second - first).toBeLessThan(35)
    expect(taken).toBeCloseTo(gate.volume, 9)
  })
})

describe('dominoes in the current', () => {
  it('go over one after another as the flood arrives and stand up again behind it', () => {
    const slope = 0.04, channel = new OpenChannel([[0, 0, 0.8], [0.5, 0, 0.34], [9, 0, 0.34 - 8.5 * slope]], 0.44)
    const row = new TileRow({ height: 0.34, width: 0.3, mass: 1.6, righting: 0.4, flat: 1.32 }, channel, Array.from({ length: 24 }, (_, i) => 1.2 + i * 0.27))
    const fell = row.at.map(() => -1), rose = row.at.map(() => -1)
    let supplied = 0, out = 0
    for (let k = 0; k < 120 * 24; k++) {
      const t = k / 120, q = t < 6 ? 0.07 : 0
      channel.add(0, q / 120, 1.2); supplied += q / 120
      row.step(1 / 120); channel.step(1 / 120); out += channel.outflow
      row.angles.forEach((angle, i) => {
        if (fell[i] < 0 && angle > 0.9) fell[i] = t
        if (fell[i] >= 0 && t > 6 && rose[i] < 0 && angle < 0.2) rose[i] = t
      })
    }
    for (let i = 0; i < fell.length; i++) {
      expect(fell[i], `tile ${i} falls`).toBeGreaterThan(i ? fell[i - 1] - 1e-9 : 0)
      expect(rose[i], `tile ${i} rights itself`).toBeGreaterThan(6)
    }
    expect(fell[23] - fell[0]).toBeGreaterThan(2)
    expect(rose[23]).toBeGreaterThan(rose[0])
    expect(out + channel.volume()).toBeCloseTo(supplied, 9)
  })
})

describe('the water dominoes', () => {
  it('run as one chain, over and over, and lose no water', { timeout: 60_000 }, async () => {
    const layout = gardenLayout('domino'), world = new PhysicsWorld(layout)
    const events: { kind: string; at: number }[] = [], was = new Map<string, boolean>()
    const watch = (kind: string, now: boolean) => { if (now && !was.get(kind)) events.push({ kind, at: world.time }); was.set(kind, now) }
    const last = world.tiles[0].angles.length - 1, tail = layout.scoops.filter(scoop => scoop.kind === 'pail').length / 2 - 1
    for (let k = 0; k < 120 / TICK; k++) {
      world.step(TICK, 1)
      watch('gate', world.gates[0].lift > 0.06)
      watch('first', world.tiles[0].angles[0] > 0.9); watch('last', world.tiles[0].angles[last] > 0.9)
      watch('seesaw', world.scoops[layout.scoops.findIndex(scoop => scoop.kind === 'seesaw')].angle > 0.3)
      watch('left', world.scoops[tail].angle > 0.9); watch('right', world.scoops[tail * 2 + 1].angle > 0.9)
      watch('siphon', world.siphons[0].primed)
      if (k % 2400 === 0) await new Promise(resolve => setTimeout(resolve))
    }
    const times = (kind: string) => events.filter(event => event.kind === kind).map(event => event.at)
    expect(times('gate').length).toBeGreaterThanOrEqual(4)
    expect(times('siphon').length).toBeGreaterThanOrEqual(2)
    // Every flood runs the whole course in order.
    times('gate').slice(0, 3).forEach((opened, i) => {
      const next = (kind: string) => times(kind).find(at => at > opened) ?? Infinity
      const first = next('first'), end = next('last'), rock = times('seesaw').find(at => at > end) ?? Infinity
      expect(first, `flood ${i}`).toBeLessThan(opened + 2)
      expect(end).toBeGreaterThan(first + 4); expect(end).toBeLessThan(first + 14)
      expect(rock).toBeLessThan(end + 4)
      for (const foot of ['left', 'right']) expect(times(foot).find(at => at > rock) ?? Infinity).toBeLessThan(rock + 8)
    })
    expect(world.escaped).toBe(0)
    expect(Math.abs(world.injected - world.drained - world.stored())).toBeLessThan(1e-9)
    expect(Math.abs(world.bucketWheels[layout.wheels[0].index]!.angle)).toBeGreaterThan(0)
    world.reset()
    expect(world.stored()).toBe(0)
    expect(world.tiles[0].angles.every(angle => angle === 0)).toBe(true)
  })
})
