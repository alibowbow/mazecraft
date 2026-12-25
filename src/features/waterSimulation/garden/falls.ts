import * as THREE from 'three'
import type { GardenLayout, Lift, Tipper, Wheel } from './layout'
import type { GardenState } from './simulation'
import { criticalDepth } from './geometry'
import { strikesNoria, TIPPER_ARM, TIPPER_RADIUS, TIPPER_TAIL, tipperPoint } from './mechanics'
import { CHAIN_NOTCH, noriaPour } from './devices'
import { GATE_STATE, PROFILE_SAMPLES, SCOOP_STATE, transportEdges } from './simulation'
import { GATE_BUCKET_DEPTH, GATE_BUCKET_REACH } from './mechanics'
import { Tray, pailShape, seesawShape } from './physics/chain'
import { createFallGeometry, createFallMaterial, FALL_CLOCK, FEET, type FallUniforms } from './fallingWater'
import { createDropletMaterial, MAX_IMPACTS, type GardenUniforms } from './materials'
import { waterLips, type WaterLip } from './surfaceMesh'

const G = 9.81
/**
 * Water in an open channel never stands above its walls: the same cap the
 * channel water shader uses, so every fall leaves from the water's surface.
 */
const OPEN_DEPTH = 0.13
export const openDepth = (q: number, width: number) => Math.min(OPEN_DEPTH, criticalDepth(q, width))
/** Slower than this it would creep down the round nose of the lip instead of springing clear of it (m/s). */
const MIN_SPEED = 0.7
export const openSpeed = (q: number, width: number) => THREE.MathUtils.clamp(q / (width * Math.max(0.01, openDepth(q, width))), MIN_SPEED, 2.2)
/** A fall fades in over the water of its own channel this far before the lip (m). */
const LIP_RUN = 0.07
const running = (q: number) => THREE.MathUtils.smoothstep(q, 0, 0.012)
const SPRAY_PER_IMPACT = 72
/** Share of its width that a free sheet keeps on a long way down: see fallReach. */
const DRAWN = 0.85
/** Width of the stream that falls into a tipping tube's mouth (m). */
const TUBE_STREAM = TIPPER_RADIUS * 1.4
/** The supply is never cut or opened at once: its valve turns this long (s). */
const VALVE_TIME = 0.8

export interface Stream {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>
  uniforms: FallUniforms
  runs: boolean
  /** When it last began and stopped to pour (s). */
  began: number
  stopped: number
  /** How long its middle falls (s). */
  fall: number
  /** How much of it strikes, or still splashes, where it lands (0–1). */
  landed: number
}

/** Water leaving an opening; the defaults are those of an open, level lip. */
interface Pour {
  /** Where its surface stands over the lip, which way and how fast it leaves (m/s). */
  x: number
  y: number
  z: number
  way: readonly [number, number]
  out: number
  down?: number
  /** What it falls on, at its middle; `feet` where that is not level, from its right edge to its left. */
  level: number
  feet?: readonly number[]
  width: number
  thickness: number
  /** Share by which it spreads (or draws in, below 0) on its way down. */
  gather?: number
  aeration?: number
  strength: number
  /** How far it runs up to the lip, and how far it sinks on the way (m). */
  lip?: readonly [number, number]
  /** It leaves a vessel's still water, not an open channel. */
  standing?: boolean
  /** The vessel it lands in. */
  into?: Basin
  /** It lands on some other part of a machine, not in a pool. */
  held?: boolean
  /** The cups it runs through: see FallUniforms. */
  cups?: readonly [number, number, number]
}

/** The still water of a tipping vessel, as seen by what falls into it. */
interface Basin { scoop: number; tray: number }

/** Where a stream comes down, and how much of it is there already (0–1). */
interface Landing { x: number; y: number; z: number; drop: number; strength: number }

export interface FallTarget {
  x: number
  y: number
  z: number
  /** Half the landing line: a vector along the width of the sheet (zero for a jet). */
  halfX: number
  halfY: number
  /** How far the broken water spreads from that line (m). */
  radius: number
  strength: number
}

/**
 * Every fall of water — source, spouts, chutes, siphons, tipping tubes — is
 * driven by the simulated discharge through that exact opening. Where falls
 * land they feed foam, rings and GPU spray. The water running up to each lip
 * is part of the pools' own surface (see surfaceMesh.ts); this passes on how
 * deep and fast it goes over.
 */
export class GardenFalls {
  readonly group = new THREE.Group()
  readonly streams: Stream[] = []
  private readonly geometry = createFallGeometry()
  private time = 0
  private readonly clock: THREE.IUniform<number> = { value: 0 }
  /** Seconds since the last update, and the source's discharge as its valve lets it through (m³/s). */
  private step = 0
  private supply = 0
  /** The clock has jumped: what runs now has long been running. */
  private jumped = false
  private readonly droplets: THREE.InstancedMesh
  private readonly dropletGeometry = new THREE.PlaneGeometry(2, 2)
  private readonly dropletMaterial: THREE.MeshBasicMaterial
  private readonly targets: FallTarget[] = []
  private readonly lips: WaterLip[]
  /** Tipping vessels, turned as the physics leaves them to find their lips. */
  readonly trays: readonly Tray[][]
  /** Wheels fed from above, by a spout or a siphon. */
  readonly wheels: readonly Wheel[]
  /** Norias that falling water drives, and what fell on each this frame: how high and how strongly. */
  private readonly norias: readonly Lift[]
  private readonly struck: { z: number; strength: number }[]
  /** How strongly the water that lands on each tipper runs off again (0–1). */
  private readonly shed: number[]

  constructor(private readonly layout: GardenLayout, private readonly uniforms: GardenUniforms) {
    this.group.name = 'garden-falls'
    this.lips = waterLips(layout)
    this.shed = layout.tippers.map(() => 0)
    this.wheels = layout.wheels.filter(wheel => wheel.overshot)
    this.norias = layout.lifts.filter(lift => lift.kind !== 'screw')
    this.struck = this.norias.map(() => ({ z: 0, strength: 0 }))
    // One for the source, one per spout and tipper, one more down each rain
    // chain; chutes and siphons have their outfall, lifts the pour into their
    // trough as well.
    const perEdge = { spout: 1, chute: 1, lift: 2, siphon: 1, sill: 0, drain: 0 }
    this.trays = layout.scoops.map(scoop => (scoop.kind === 'pail' ? pailShape : seesawShape)(scoop.size, scoop.width).trays.map(section => new Tray(section, scoop.width)))
    // A gate spills into its bucket, which leaks; a scoop may pour over either lip.
    const count = 1 + layout.tippers.length + layout.gates.length * 2 + layout.scoops.length * 2 + this.wheels.length + this.norias.length + layout.edges.reduce((sum, edge) => sum + perEdge[edge.kind] + (edge.chain ? 1 : 0), 0)
    for (let i = 0; i < count; i++) {
      const { material, uniforms: own } = createFallMaterial(uniforms, this.clock)
      own.uSeed.value = i * 0.381966 % 1
      const mesh = new THREE.Mesh(this.geometry, material)
      mesh.frustumCulled = false; mesh.receiveShadow = true
      mesh.renderOrder = 5
      mesh.visible = false
      this.group.add(mesh)
      this.streams.push({ mesh, uniforms: own, runs: false, began: 0, stopped: -Infinity, fall: 0, landed: 0 })
    }
    const total = MAX_IMPACTS * SPRAY_PER_IMPACT
    const slots = new Float32Array(total), seeds = new Float32Array(total * 4)
    let state = 11
    const random = () => { const n = Math.sin(state++ * 91.7) * 43758.5453; return n - Math.floor(n) }
    for (let i = 0; i < total; i++) {
      slots[i] = Math.floor(i / SPRAY_PER_IMPACT)
      for (let k = 0; k < 4; k++) seeds[i * 4 + k] = random()
    }
    this.dropletGeometry.setAttribute('aSlot', new THREE.InstancedBufferAttribute(slots, 1))
    this.dropletGeometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4))
    this.dropletMaterial = createDropletMaterial(uniforms)
    this.droplets = new THREE.InstancedMesh(this.dropletGeometry, this.dropletMaterial, total)
    this.droplets.frustumCulled = false
    this.droplets.renderOrder = 6
    this.droplets.name = 'garden-spray'
    this.group.add(this.droplets)
  }

  private pour(index: number, { x, y, z, way, out, down = 0, level, width, thickness, gather = 0.05, aeration = 0.5, strength, lip, standing = false, into, feet, held = false, cups }: Pour): Landing {
    const stream = this.streams[index], u = stream.uniforms, now = this.time, runs = strength > 0.004
    const falling = (to: number) => (Math.sqrt(down * down + 2 * G * Math.max(0, z - to)) - down) / G
    const drop = Math.max(0, z - Math.min(level, ...feet ?? [])), seconds = falling(z - drop), middle = falling(level)
    if (runs !== stream.runs) {
      stream.runs = runs
      if (!runs) stream.stopped = now
      else if (now - stream.stopped > 0.15) stream.began = this.jumped ? now - 1e3 : now
    }
    if (runs) {
      // What it fell on has moved away: from there it falls on, no faster than water does.
      const before = stream.fall
      if (!this.jumped && stream.mesh.visible && middle > before + this.step + 0.02) stream.began = Math.max(stream.began, now - before)
      stream.fall = middle
      u.uStart.value.set(x, y, z); u.uDirection.value.set(way[0], way[1])
      u.uLaunch.value.set(Math.max(0.02, out), down, seconds)
      u.uLip.value.set(lip?.[0] ?? 0, lip?.[1] ?? 0)
      u.uFallWidth.value = width; u.uGather.value = gather; u.uStanding.value = standing ? 1 : 0
      if (into) {
        const { at, direction, z: pivot } = this.layout.scoops[into.scoop], tray = this.trays[into.scoop][into.tray], [from, to] = tray.span()
        u.uBasin.value.set(at[0], at[1], direction[0], direction[1])
        u.uBasinSpan.value.set(from, to, tray.width / 2, tray.volume > 0.0008 ? pivot + tray.level : -100)
      } else u.uBasinSpan.value.w = -100
      u.uHeld.value = held || into || feet ? 1 : 0
      u.uCups.value.set(...cups ?? [0, 0, 0])
      for (let k = 0; k < FEET; k++) u.uFeet.value[k] = feet ? falling(feet[k]) : seconds
      u.uStrength.value = strength; u.uAeration.value = aeration
      u.uThickness.value = THREE.MathUtils.clamp(thickness, 0.004, OPEN_DEPTH)
    }
    // What has left the lip falls on after the pour has ended.
    const poured = now - stream.began, ended = runs ? -1 : now - stream.stopped, time = u.uLaunch.value.z
    stream.mesh.visible = drop > 0.01 && time > 0.03 && ended < time + 0.25
    if (stream.mesh.visible) {
      u.uPoured.value.set(poured, ended)
      u.uTurns.value = (u.uTurns.value + this.step / time) % 1024
    }
    const arrived = THREE.MathUtils.smoothstep(poured, middle, middle + 0.12) * (1 - THREE.MathUtils.smoothstep(ended, stream.fall, stream.fall + 0.2))
    // What has splashed up does not vanish with the next gap in the stream.
    stream.landed = this.jumped ? arrived : Math.max(arrived, stream.landed - this.step / 0.25)
    const reach = out * middle
    return { x: x + way[0] * reach, y: y + way[1] * reach, z: level, drop, strength: u.uStrength.value * stream.landed }
  }

  /** A free fall from the open end of a channel whose water stands at `z`. */
  private fall(index: number, x: number, y: number, z: number, way: readonly [number, number], level: number,
    q: number, width: number, aeration: number, gather = 0.05, { into, feet, held }: Pick<Pour, 'into' | 'feet' | 'held'> = {}): void {
    const thickness = openDepth(q, width)
    const { drop, ...at } = this.pour(index, { x, y, z, way, out: openSpeed(q, width), level, width: width * 0.99, thickness, lip: [LIP_RUN, 0], gather, aeration, strength: running(q), into, feet, held })
    if (drop < 0.03) return
    const half = width * (1 + gather) * 0.39
    this.land(at.x, at.y, level, [-way[1] * half, way[0] * half], 0.08 + 0.09 * Math.min(1, drop), at.strength * (0.4 + drop))
  }

  /** Where the parts of a stream cross its width: of `half` on either side of the middle, from its right edge to its left. */
  private parts(half: number): number[] { return Array.from({ length: FEET }, (_, k) => (2 * k / (FEET - 1) - 1) * half) }

  /**
   * What water leaving (x, y, z) meets first on its way down to `level`: a
   * tipping vessel, its water, or the pool; at its middle and across its
   * width; and how much room there is for it.
   */
  private below(x: number, y: number, z: number, way: readonly [number, number], out: number, except: number, level: number, width: number): { level: number; feet?: number[]; room: number; into?: Basin } {
    const seconds = Math.sqrt(2 * Math.max(0, z - level) / G), throwing = out * seconds + width / 2
    const near = this.layout.scoops.filter(scoop => scoop.index !== except && Math.hypot(scoop.at[0] - x, scoop.at[1] - y) < throwing + scoop.size + scoop.width / 2)
    if (!near.length) return { level, room: Infinity }
    const meets = (x: number, y: number) => {
      let found: { level: number; room: number; into: Basin } | undefined, soonest = Infinity
      // A stream has a front as well as a middle: a wall that rises ahead meets that first.
      for (const ahead of [0, 0.05]) for (const scoop of near) {
        const i = scoop.index, [dx, dy] = scoop.direction
        const px = x + way[0] * ahead - scoop.at[0], py = y + way[1] * ahead - scoop.at[1]
        const along = px * dx + py * dy, aside = py * dx - px * dy, onward = (way[0] * dx + way[1] * dy) * out, across = (way[1] * dx - way[0] * dy) * out
        const steps = 24, half = scoop.width / 2
        for (let n = 1; n <= steps; n++) {
          const t0 = seconds * (n - 1) / steps, t1 = seconds * n / steps
          if (t0 > soonest) break
          if (Math.abs(aside + across * t1) > half) continue
          const x0 = along + onward * t0, z0 = z - G / 2 * t0 * t0 - scoop.z, x1 = along + onward * t1, z1 = z - G / 2 * t1 * t1 - scoop.z
          for (let k = 0; k < this.trays[i].length; k++) {
            const tray = this.trays[i][k], [fromX, fromZ, toX, toZ] = tray.lips
            // Coming from beside it, the vessel's end stands in the way up to the line between its lips.
            const beside = Math.abs(aside + across * t0) > half && x1 > fromX && x1 < toX && z1 > tray.top(x1) && z1 < fromZ + (toZ - fromZ) * (x1 - fromX) / (toX - fromX)
            const met = beside ? 0 : tray.meets(x0, z0, x1, z1), t = t0 + (t1 - t0) * met
            if (met < 0 || t >= soonest) continue
            soonest = t; found = { level: Math.min(z, z - G / 2 * t * t), room: scoop.width, into: { scoop: i, tray: k } }
          }
        }
      }
      return found
    }
    // Right over the gap between a seesaw's two trays, whichever tray lies beside it.
    const middle = meets(x, y) ?? meets(x - way[1] * 0.03, y + way[0] * 0.03)
    if (!middle) return { level, room: Infinity }
    // Vessels hang turned to one another: a wall meets one edge of the stream before the other.
    const feet = this.parts(Math.min(width, middle.room * 0.88) * DRAWN / 2).map(aside => aside === 0 ? middle.level : meets(x - way[1] * aside, y + way[0] * aside)?.level ?? middle.level)
    return { ...middle, feet }
  }

  /** Where water leaving (x, y, z) meets a tipping tube: inside its mouth, or on the brass once it has swung down. */
  private onTube(tipper: Tipper, angle: number, x: number, y: number, z: number, way: readonly [number, number], out: number, level: number, width: number): { level: number; feet: number[]; sheds: boolean } {
    const seconds = Math.sqrt(2 * Math.max(0, z - level) / G), cos = Math.cos(angle), sin = Math.sin(angle), [dx, dy] = tipper.direction
    let sheds = false
    const feet = this.parts(width / 2).map(aside => {
      // The tube is round: beside its middle its brass lies lower and its floor higher.
      const outside = Math.sqrt(Math.max(0, TIPPER_RADIUS ** 2 - aside * aside)), inside = Math.sqrt(Math.max(0, (TIPPER_RADIUS * 0.86) ** 2 - aside * aside))
      for (let n = 1; n <= 48; n++) {
        const t = seconds * n / 48, at = z - G / 2 * t * t, up = at - tipper.pivotZ
        const ahead = (x + way[0] * out * t - tipper.pivot[0]) * dx + (y + way[1] * out * t - tipper.pivot[1]) * dy
        const along = ahead * cos - up * sin, over = ahead * sin + up * cos
        if (along < -TIPPER_ARM || along > TIPPER_TAIL || Math.abs(over) > outside) continue
        // Through the open end it falls on to the wall below; else it is the outside that stops it.
        const shut = over > outside * 0.8
        if (aside === 0) sheds = shut || angle < 0
        return Math.max(level, shut ? at - 0.015 : tipperPoint(tipper, along + 0.04, angle, -inside)[2])
      }
      return level
    })
    return { level: feet[(FEET - 1) / 2], feet, sheds }
  }

  /** Height at which a jet strikes the rim of the wheel it drives. */
  private onWheel(wheel: Wheel, x: number, y: number, z: number, way: readonly [number, number], out: number, down: number, level: number): number {
    const [dx, dy] = wheel.direction
    for (let at = z, t = 0; at > level; t += 0.01, at = z - down * t - G / 2 * t * t) {
      const ahead = (x + way[0] * out * t - wheel.center[0]) * dx + (y + way[1] * out * t - wheel.center[1]) * dy
      if (Math.hypot(ahead, at - wheel.z) < wheel.radius * 0.9) return at
    }
    return level
  }

  /** Height at which water falling into `pool` strikes the floats of its noria, or `level` when it falls clear. */
  private onNoria(pool: number, x: number, y: number, z: number, way: readonly [number, number], out: number, down: number, level: number, strength: number): number {
    const k = this.norias.findIndex(lift => lift.pool === pool)
    if (k < 0) return level
    const time = strikesNoria(this.norias[k], x, y, z, way[0] * out, way[1] * out, down)
    if (time < 0) return level
    const at = z - down * time - G / 2 * time * time
    this.struck[k].z = at; this.struck[k].strength = Math.max(this.struck[k].strength, strength)
    return at
  }

  private land(x: number, y: number, z: number, [halfX, halfY]: readonly [number, number], radius: number, strength: number): void {
    if (strength > 0.01) this.targets.push({ x, y, z, halfX, halfY, radius, strength: Math.min(1, strength) })
  }

  /** The falls carry the pools' water: the same colour through the same thickness. */
  setTint(color: THREE.Color, distance: number): void {
    for (const { uniforms } of this.streams) { uniforms.uFallTint.value.copy(color); uniforms.uFallDepth.value = distance }
  }

  /** Spray is lit by the open sky: the mood's white. */
  setLight(color: THREE.Color): void { this.dropletMaterial.color.copy(color) }

  private valve(wanted: number): number {
    const turn = Math.max(wanted, this.supply, 0.02) * this.step / VALVE_TIME
    return this.supply = this.jumped ? wanted : THREE.MathUtils.clamp(wanted, this.supply - turn, this.supply + turn)
  }

  update(state: GardenState, inflow: boolean): void {
    this.targets.length = 0
    for (const struck of this.struck) struck.strength = 0
    const { layout } = this
    if (state.time < this.time) {
      for (const stream of this.streams) { stream.runs = false; stream.stopped = -Infinity }
      this.time = this.supply = 0
    }
    this.jumped = state.time > this.time + 1
    this.step = state.time - this.time
    this.time = state.time
    this.clock.value = state.time % FALL_CLOCK
    const level = (pool: number) => state.levels[pool]
    const { source } = layout
    const q0 = this.valve(inflow ? state.sourceRate : 0)
    // How the water goes over every lip: its surface, depth and speed there.
    this.lips.forEach((lip, i) => {
      const q = lip.edge < 0 ? q0 : Math.max(0, state.discharge[lip.edge])
      const h = openDepth(q, lip.width)
      this.uniforms.uLips.value[i].set(lip.crest + h, h, openSpeed(q, lip.width), running(q))
    })
    let index = 0
    this.fall(index++, source.lip[0], source.lip[1], source.lipZ + openDepth(q0, source.width), source.direction, level(source.pool), q0, source.width, 0.5)
    for (const edge of layout.edges) {
      const q = state.discharge[edge.index]
      if (edge.kind === 'spout') {
        const flow = Math.max(0, q), h = openDepth(flow, edge.width), end = edge.lipEnd!
        if (edge.chain) {
          // Through the notch in the board across the lip into the ring of a
          // rain chain, then down it: a thin, aerated trickle from cup to cup.
          const x = end[0] + edge.normal[0] * 0.05, y = end[1] + edge.normal[1] * 0.05
          this.pour(index++, { x: end[0], y: end[1], z: edge.crest + h, way: edge.normal, out: 0.36, level: edge.crest - 0.09, width: CHAIN_NOTCH + 0.01, thickness: h, gather: 0.09 / CHAIN_NOTCH - 1, aeration: 0.2, strength: running(flow), lip: [LIP_RUN, 0] })
          const trickle = this.pour(index++, { x, y, z: edge.crest - 0.02, way: edge.normal, out: 0, down: 0.5, level: level(edge.b), width: 0.062, thickness: 0.03, gather: 0, aeration: 0.45, strength: running(flow), cups: [0.115, 0.14, Math.ceil((edge.crest - layout.pools[edge.b].floor - 0.22) / 0.14) - 1] })
          this.land(x, y, trickle.z, [0, 0], 0.08, trickle.strength * 0.4)
          continue
        }
        // A jet over a tipper lands in its raised mouth, or on the tube when that has swung down.
        let landing = level(edge.b), feet: number[] | undefined
        if (edge.tipper !== undefined) {
          const met = this.onTube(layout.tippers[edge.tipper], state.tipperAngles[edge.tipper], end[0], end[1], edge.crest + h, edge.normal, openSpeed(flow, edge.width), landing, TUBE_STREAM)
          landing = met.level; feet = met.feet; this.shed[edge.tipper] = met.sheds ? running(flow) * 0.7 : 0
        }
        const driven = this.wheels.find(wheel => wheel.edge === edge.index)
        const onto = edge.tipper === undefined && !driven ? this.onNoria(edge.b, end[0], end[1], edge.crest + h, edge.normal, openSpeed(flow, edge.width), 0, landing, running(flow)) : landing
        const drives = onto !== landing; landing = onto
        if (driven) landing = this.onWheel(driven, end[0], end[1], edge.crest + h, edge.normal, openSpeed(flow, edge.width), 0, landing)
        // The nose of the lip gathers it for the tube's mouth.
        const gather = edge.tipper !== undefined ? Math.min(0, TUBE_STREAM / DRAWN / edge.width - 1) : 0.05
        this.fall(index++, end[0], end[1], edge.crest + h, edge.normal, landing, flow, edge.width, edge.tipper !== undefined ? 0.2 : 0.55, gather, { feet, held: !!driven || drives })
      } else if (edge.kind === 'sill') {
        // Over a step the pools' own surface bends down; only its foot breaks.
        const forward = q >= 0, sign = forward ? 1 : -1
        const lower = level(forward ? edge.b : edge.a), drop = level(forward ? edge.a : edge.b) - lower
        const strength = THREE.MathUtils.smoothstep(Math.abs(q), 0.002, 0.02) * THREE.MathUtils.smoothstep(drop, 0.02, 0.12)
        if (strength > 0.01) {
          const first = edge.points[0], last = edge.points[edge.points.length - 1]
          const length = Math.hypot(last[0] - first[0], last[1] - first[1]) || 1, half = edge.width * 0.48 / length
          this.land((first[0] + last[0]) / 2 + edge.normal[0] * sign * 0.14, (first[1] + last[1]) / 2 + edge.normal[1] * sign * 0.14, lower,
            [(last[0] - first[0]) * half, (last[1] - first[1]) * half], 0.06, strength * (0.45 + drop * 1.5))
        }
      }
    }
    // Each tipper's surge pours from its mouth, back under the spout.
    for (const tipper of layout.tippers) {
      const i = tipper.index, pour = state.tipperPours[i], angle = state.tipperAngles[i]
      const [x, y, z] = tipperPoint(tipper, -TIPPER_ARM + 0.015, angle, -TIPPER_RADIUS * 0.28)
      // While it hangs down, what still lands on it runs off its end.
      const strength = Math.max(this.shed[i], THREE.MathUtils.smoothstep(pour, 0, 0.008))
      // It slides down the tube and leaves along it.
      const back: [number, number] = [-tipper.direction[0], -tipper.direction[1]]
      const out = 0.7 * Math.cos(angle), down = 0.1 + 0.7 * Math.max(0, -Math.sin(angle)), pool = level(tipper.pool)
      const onto = this.onNoria(tipper.pool, x, y, z, back, out, down, pool, strength)
      const { drop, ...at } = this.pour(index++, { x, y, z, way: back, out, down, level: onto, held: onto !== pool, width: TIPPER_RADIUS * 1.45, thickness: TIPPER_RADIUS * 0.6, gather: 0.3, strength })
      this.land(at.x, at.y, at.z, [-back[1] * 0.1, back[0] * 0.1], 0.12, at.strength * (0.5 + drop))
    }
    for (const gate of layout.gates) {
      const [lift, load, , over] = state.gates.subarray(gate.index * GATE_STATE, gate.index * GATE_STATE + GATE_STATE)
      const strength = THREE.MathUtils.smoothstep(over, 0, 0.006), out = GATE_BUCKET_REACH - 0.06, [dx, dy] = gate.direction
      const bottom = gate.bucketTop - lift - GATE_BUCKET_DEPTH, surface = bottom + GATE_BUCKET_DEPTH * load
      this.pour(index++, { x: gate.at[0] + dx * out, y: gate.at[1] + dy * out, z: gate.crest + gate.blade + lift - 0.03, way: gate.direction, out: 0.3, level: surface, width: 0.16, thickness: 0.025, gather: -0.2, aeration: 0.35, strength })
      const leak = THREE.MathUtils.smoothstep(load, 0.02, 0.25)
      this.pour(index++, { x: gate.bucket[0], y: gate.bucket[1], z: bottom, way: gate.direction, out: 0, down: 0.8, level: bottom - 0.22, width: 0.03, thickness: 0.026, gather: -0.1, aeration: 0.4, strength: leak * 0.8 })
    }
    this.trays.forEach((trays, i) => trays.forEach((tray, k) => {
      tray.volume = state.scoops[i * SCOOP_STATE + 1 + k]
      tray.turn(state.scoops[i * SCOOP_STATE]); tray.settle()
    }))
    layout.scoops.forEach((scoop, i) => {
      const trays = this.trays[i], [dx, dy] = scoop.direction
      for (const side of [0, 1]) {
        const tray = trays[side ? trays.length - 1 : 0], sign = side ? 1 : -1
        // Critical flow over the lip, as the physics pours it: the level
        // surface runs up to the mouth and draws down on its way over.
        const head = tray.head(side), depth = head * 2 / 3, lip = tray.lips[side * 2], run = Math.max(0, (lip - tray.span()[side]) * sign)
        const out = THREE.MathUtils.clamp(Math.sqrt(G * depth), 0.3, 1.6), way: [number, number] = [dx * sign, dy * sign], x = scoop.at[0] + dx * lip, y = scoop.at[1] + dy * lip, z = scoop.z + tray.lips[side * 2 + 1] + depth
        const width = scoop.width * 0.94, foot = depth > 0.001 ? this.below(x, y, z, way, out, i, level(scoop.pool), width * 1.02) : { level: level(scoop.pool), room: Infinity }
        const { drop, ...at } = this.pour(index++, {
          x, y, z, way, out, level: foot.level, feet: foot.feet, into: foot.into, standing: true, width, thickness: Math.max(0.012, depth), gather: Math.min(0.02, foot.room * 0.88 / width - 1), strength: THREE.MathUtils.smoothstep(depth, 0.001, 0.012), lip: [run, head - depth],
        })
        this.land(at.x, at.y, at.z, [-dy * scoop.width * 0.42, dx * scoop.width * 0.42], 0.09, at.strength * (0.35 + drop * 0.7 + depth * 8))
      }
    })
    // Chutes, noria troughs and siphons.
    transportEdges(layout).forEach((edge, row) => {
      const path = edge.path!, first = path[0], last = path[path.length - 1], before = path[path.length - 2]
      const arriving = Math.max(0, state.channelFlow[row * PROFILE_SAMPLES + PROFILE_SAMPLES - 1])
      const width = edge.kind === 'lift' ? layout.lifts[edge.lift!].width * 0.9 : edge.width
      if (edge.kind === 'lift') {
        // Pots turning over the top of the wheel pour straight down into the
        // trough that runs beneath their path.
        const lift = layout.lifts[edge.lift!], load = Math.max(0, state.liftLoads[edge.lift!])
        const pour = noriaPour(lift, state.noriaAngles[edge.lift!])
        const back: [number, number] = [-lift.direction[0], -lift.direction[1]]
        const at = this.pour(index++, { x: pour.x, y: pour.y, z: pour.z, way: back, out: 0.3, down: 0.4, level: first[2] + 0.02, width: 0.2, thickness: 0.06, gather: 0.15, strength: pour.runs ? THREE.MathUtils.smoothstep(load, 0, 0.02) : 0 })
        this.land(at.x, at.y, at.z, [0, 0], 0.12, at.strength * Math.min(1, load * 20))
      }
      const dx = last[0] - before[0], dy = last[1] - before[1], l = Math.hypot(dx, dy) || 1
      // Leaving the open end the stream pulls in from the walls and aerates.
      const way: [number, number] = [dx / l, dy / l], z = last[2] + openDepth(arriving, width)
      const pool = level(edge.b), onto = arriving > 0 ? this.onNoria(edge.b, last[0], last[1], z, way, openSpeed(arriving, width), 0, pool, running(arriving)) : pool
      const foot = arriving <= 0 || onto !== pool ? { level: onto, room: Infinity, held: onto !== pool } : this.below(last[0], last[1], z, way, openSpeed(arriving, width), -1, pool, width * 0.84)
      this.fall(index++, last[0], last[1], z, way, foot.level, arriving, width, 0.65, Math.min(-0.16, foot.room * 0.88 / width - 1), foot)
    })
    for (const siphon of layout.siphons) {
      const edge = layout.edges[siphon.edge], q = Math.max(0, state.discharge[edge.index])
      const outlet = siphon.path[siphon.path.length - 1], inlet = siphon.path[0], across = Math.hypot(outlet[0] - inlet[0], outlet[1] - inlet[1]) || 1
      // A round jet straight down out of the pipe mouth, as thick as its flow and drawn thinner as it speeds up.
      const bore = Math.min(siphon.diameter * 0.8, Math.max(0.05, Math.sqrt(q / 1.6 * 4 / Math.PI)))
      const way: [number, number] = [(outlet[0] - inlet[0]) / across, (outlet[1] - inlet[1]) / across]
      const from: [number, number, number] = [outlet[0] + way[0] * bore * 0.4, outlet[1] + way[1] * bore * 0.4, outlet[2] + 0.01]
      const driven = this.wheels.find(wheel => wheel.edge === edge.index)
      const jet = this.pour(index++, { x: from[0], y: from[1], z: from[2], way, out: 0, down: 1.6, level: driven ? this.onWheel(driven, ...from, way, 0, 1.6, level(edge.b)) : level(edge.b), held: !!driven, width: bore, thickness: bore, gather: -0.2, aeration: 0.8, strength: THREE.MathUtils.smoothstep(q, 0, 0.02) })
      this.land(outlet[0], outlet[1], jet.z, [0, 0], siphon.diameter * 0.5 + bore * 0.5, jet.strength * Math.min(1, q * 16))
    }
    // Its buckets carry the water round and empty it low on the downstream side.
    for (const wheel of this.wheels) {
      const edge = layout.edges[wheel.edge], [dx, dy] = wheel.direction, q = Math.max(0, state.discharge[wheel.edge]), width = wheel.width * 0.8
      const { drop, ...at } = this.pour(index++, { x: wheel.center[0] + dx * wheel.radius * 0.75, y: wheel.center[1] + dy * wheel.radius * 0.75, z: wheel.z - wheel.radius * 0.5, way: wheel.direction, out: 0.4, down: 0.8, level: level(edge.b), width, thickness: Math.max(0.012, q / width / 0.9), gather: 0.1, aeration: 0.9, strength: running(q) * 0.75 })
      this.land(at.x, at.y, at.z, [-dy * width * 0.45, dx * width * 0.45], 0.1, at.strength * (0.5 + drop))
    }
    // What struck a noria's floats rides down on them and runs off at the foot of the wheel.
    this.norias.forEach((lift, k) => {
      const struck = this.struck[k], [dx, dy] = lift.direction, R = lift.radius, pool = level(lift.pool), width = lift.width * 0.85
      const z = Math.min(struck.z, lift.hub - R * 0.45), out = -Math.sqrt(Math.max(0, R * R - (lift.hub - z) ** 2)) - 0.03
      const { drop, ...at } = this.pour(index++, { x: lift.center[0] + dx * out, y: lift.center[1] + dy * out, z, way: lift.direction, out: 0.35, down: 0.9, level: pool, width, thickness: 0.05, gather: 0.12, aeration: 0.95, strength: struck.strength * 0.7 })
      this.land(at.x, at.y, at.z, [-dy * width * 0.45, dx * width * 0.45], 0.12, at.strength * (0.5 + drop))
    })
    const drain = layout.edges.find(edge => edge.kind === 'drain')
    if (drain) {
      const rate = Math.max(0, state.discharge[drain.index])
      this.uniforms.uDrain.value.set(drain.points[0][0], drain.points[0][1], level(drain.a), THREE.MathUtils.smoothstep(rate, 0, 0.03))
    }
    // In a very long course the gentlest landings go without.
    if (this.targets.length > MAX_IMPACTS) this.targets.sort((a, b) => b.strength - a.strength)
    const { uImpacts, uImpactLines, uImpactCount } = this.uniforms
    const count = uImpactCount.value = Math.min(MAX_IMPACTS, this.targets.length)
    for (let i = 0; i < MAX_IMPACTS; i++) {
      const target = this.targets[i]
      if (i < count) {
        uImpacts.value[i].set(target.x, target.y, target.radius, target.strength)
        uImpactLines.value[i].set(target.halfX, target.halfY, target.z, 0)
      } else { uImpacts.value[i].set(0, 0, 0.1, 0); uImpactLines.value[i].set(0, 0, -10, 0) }
    }
  }

  dispose(): void {
    this.geometry.dispose()
    for (const { mesh } of this.streams) mesh.material.dispose()
    this.dropletGeometry.dispose(); this.dropletMaterial.dispose(); this.droplets.dispose()
    this.group.clear()
  }
}
