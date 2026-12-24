import * as THREE from 'three'
import type { GardenLayout } from './layout'
import type { GardenState } from './simulation'
import { criticalDepth, sourceMouth } from './geometry'
import { TIPPER_ARM, TIPPER_RADIUS, tipperPoint } from './mechanics'
import { noriaPour } from './devices'
import { GATE_STATE, PROFILE_SAMPLES, SCOOP_STATE, transportEdges } from './simulation'
import { GATE_BUCKET_DEPTH, GATE_BUCKET_REACH } from './mechanics'
import { Tray, pailShape, seesawShape } from './physics/chain'
import { createFallGeometry, createFallMaterial, type FallUniforms } from './fallingWater'
import { createDropletMaterial, MAX_IMPACTS, type GardenUniforms } from './materials'
import { waterLips, type WaterLip } from './surfaceMesh'

const G = 9.81
/**
 * Water in an open channel never stands above its walls: the same cap the
 * channel water shader uses, so every fall leaves from the water's surface.
 */
const OPEN_DEPTH = 0.13
const openDepth = (q: number, width: number) => Math.min(OPEN_DEPTH, criticalDepth(q, width))
const openSpeed = (q: number, width: number) => THREE.MathUtils.clamp(q / (width * Math.max(0.01, openDepth(q, width))), 0.25, 2.2)
const running = (q: number) => THREE.MathUtils.smoothstep(q, 0, 0.012)
const SPRAY_PER_IMPACT = 72

export interface Stream {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>
  uniforms: FallUniforms
  runs: boolean
  /** When it last began and stopped to pour (s). */
  began: number
  stopped: number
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
  /** What it falls on. */
  level: number
  width: number
  thickness: number
  /** Share by which it spreads (or draws in, below 0) on its way down. */
  gather?: number
  aeration?: number
  strength: number
  /** How far it runs up to the lip, and how far it sinks on the way (m). */
  lip?: readonly [number, number]
}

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
  /** The clock has jumped: what runs now has long been running. */
  private jumped = false
  private readonly droplets: THREE.InstancedMesh
  private readonly dropletGeometry = new THREE.PlaneGeometry(2, 2)
  private readonly dropletMaterial: THREE.MeshBasicMaterial
  private readonly targets: FallTarget[] = []
  private readonly lips: WaterLip[]
  /** Tipping vessels, turned as the physics leaves them to find their lips. */
  private readonly trays: Tray[][]

  constructor(private readonly layout: GardenLayout, private readonly uniforms: GardenUniforms) {
    this.group.name = 'garden-falls'
    this.lips = waterLips(layout)
    // Two for the source, one per spout and tipper, one more down each rain
    // chain; chutes and siphons have their outfall, lifts the pour into their
    // trough as well.
    const perEdge = { spout: 1, chute: 1, lift: 2, siphon: 1, sill: 0, drain: 0 }
    this.trays = layout.scoops.map(scoop => (scoop.kind === 'pail' ? pailShape : seesawShape)(scoop.size, scoop.width).trays.map(section => new Tray(section, scoop.width)))
    // A gate spills into its bucket, which leaks; a scoop may pour over either lip.
    const count = 2 + layout.tippers.length + layout.gates.length * 2 + layout.scoops.length * 2 + layout.edges.reduce((sum, edge) => sum + perEdge[edge.kind] + (edge.chain ? 1 : 0), 0)
    for (let i = 0; i < count; i++) {
      const { material, uniforms: own } = createFallMaterial(uniforms)
      own.uSeed.value = i * 0.381966 % 1
      const mesh = new THREE.Mesh(this.geometry, material)
      mesh.frustumCulled = false
      mesh.renderOrder = 5
      mesh.visible = false
      this.group.add(mesh)
      this.streams.push({ mesh, uniforms: own, runs: false, began: 0, stopped: -Infinity })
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

  private pour(index: number, { x, y, z, way, out, down = 0, level, width, thickness, gather = 0.05, aeration = 0.5, strength, lip }: Pour): Landing {
    const stream = this.streams[index], u = stream.uniforms, now = this.time, runs = strength > 0.004
    const drop = Math.max(0, z - level), seconds = (Math.sqrt(down * down + 2 * G * drop) - down) / G
    if (runs !== stream.runs) {
      stream.runs = runs
      if (!runs) stream.stopped = now
      else if (now - stream.stopped > 0.15) stream.began = this.jumped ? now - 1e3 : now
    }
    if (runs) {
      u.uStart.value.set(x, y, z); u.uDirection.value.set(way[0], way[1])
      u.uLaunch.value.set(Math.max(0.02, out), down, seconds)
      u.uLip.value.set(lip?.[0] ?? 0, lip?.[1] ?? 0)
      u.uFallWidth.value = width; u.uGather.value = gather
      u.uStrength.value = strength; u.uAeration.value = aeration
      u.uThickness.value = THREE.MathUtils.clamp(thickness, 0.004, OPEN_DEPTH)
    }
    // What has left the lip falls on after the pour has ended.
    const poured = now - stream.began, ended = runs ? -1 : now - stream.stopped, time = u.uLaunch.value.z
    stream.mesh.visible = drop > 0.01 && ended < time + 0.25
    if (stream.mesh.visible) u.uPoured.value.set(poured, ended)
    const arrived = THREE.MathUtils.smoothstep(poured, seconds, seconds + 0.12) * (1 - THREE.MathUtils.smoothstep(ended, time, time + 0.2))
    const reach = out * seconds
    return { x: x + way[0] * reach, y: y + way[1] * reach, z: level, drop, strength: u.uStrength.value * arrived }
  }

  /** A free fall from the open end of a channel whose water stands at `z`. */
  private fall(index: number, x: number, y: number, z: number, way: readonly [number, number], level: number,
    q: number, width: number, aeration: number, gather = 0.05): void {
    const thickness = openDepth(q, width)
    const { drop, ...at } = this.pour(index, { x, y, z, way, out: openSpeed(q, width), level, width: width * 0.99, thickness, lip: [0.05, 0], gather, aeration, strength: running(q) })
    if (drop < 0.03) return
    const half = width * (1 + gather) * 0.44
    this.land(at.x, at.y, level, [-way[1] * half, way[0] * half], 0.07 + 0.08 * Math.min(1, drop), at.strength * (0.4 + drop))
  }

  /**
   * What water leaving (x, y, z) meets first on its way down to `level`: a
   * tipping vessel, its water, or the pool; and how much room there is for it.
   */
  private below(x: number, y: number, z: number, way: readonly [number, number], out: number, except: number, level: number): { level: number; room: number } {
    const seconds = Math.sqrt(2 * Math.max(0, z - level) / G)
    for (let n = 1; n <= 24; n++) {
      const t = seconds * n / 24, at = z - G / 2 * t * t
      for (let i = 0; i < this.trays.length; i++) {
        if (i === except) continue
        const scoop = this.layout.scoops[i], [dx, dy] = scoop.direction
        const px = x + way[0] * out * t - scoop.at[0], py = y + way[1] * out * t - scoop.at[1]
        if (Math.abs(py * dx - px * dy) > scoop.width / 2) continue
        for (const tray of this.trays[i]) {
          const top = scoop.z + tray.top(px * dx + py * dy)
          if (at <= top) return { level: Math.min(top, z), room: scoop.width }
        }
      }
    }
    return { level, room: Infinity }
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

  update(state: GardenState, inflow: boolean): void {
    this.targets.length = 0
    const { layout } = this
    if (state.time < this.time) {
      for (const stream of this.streams) { stream.runs = false; stream.stopped = -Infinity }
      this.time = 0
    }
    this.jumped = state.time > this.time + 1
    this.time = state.time
    const level = (pool: number) => state.levels[pool]
    const { source } = layout
    const q0 = inflow ? state.sourceRate : 0
    // How the water goes over every lip: its surface, depth and speed there.
    this.lips.forEach((lip, i) => {
      const q = lip.edge < 0 ? q0 : Math.max(0, state.discharge[lip.edge])
      const h = openDepth(q, lip.width)
      this.uniforms.uLips.value[i].set(lip.crest + h, h, openSpeed(q, lip.width), running(q))
    })
    let index = 0
    // The source bowl brims over into the gutter below its rim.
    const mouth = sourceMouth(layout), h0 = openDepth(q0, source.width)
    const brim = this.pour(index++, { ...mouth, way: source.direction, out: 0.7, level: source.lipZ + h0, width: source.width * 0.97, thickness: 0.035, gather: 0, aeration: 0.2, strength: running(q0), lip: [0.06, 0] })
    if (brim.drop > 0.03) this.land(brim.x, brim.y, brim.z, [0, 0], 0.09, brim.strength * 0.25)
    this.fall(index++, source.lip[0], source.lip[1], source.lipZ + h0, source.direction, level(source.pool), q0, source.width, 0.5)
    for (const edge of layout.edges) {
      const q = state.discharge[edge.index]
      if (edge.kind === 'spout') {
        const flow = Math.max(0, q), h = openDepth(flow, edge.width), end = edge.lipEnd!
        if (edge.chain) {
          // Drawn together over the lip into the ring of a rain chain, then
          // down it: a thin, aerated trickle from cup to cup.
          const x = end[0] + edge.normal[0] * 0.05, y = end[1] + edge.normal[1] * 0.05
          this.pour(index++, { x: end[0], y: end[1], z: edge.crest + h, way: edge.normal, out: 0.36, level: edge.crest - 0.07, width: edge.width * 0.99, thickness: h, gather: 0.08 / edge.width - 1, aeration: 0.2, strength: running(flow), lip: [0.05, 0] })
          const trickle = this.pour(index++, { x, y, z: edge.crest - 0.02, way: edge.normal, out: 0, down: 0.5, level: level(edge.b), width: 0.07, thickness: 0.03, gather: 0, aeration: 0.85, strength: running(flow) })
          this.land(x, y, trickle.z, [0, 0], 0.08, trickle.strength * 0.4)
          continue
        }
        // A jet over a tipper lands in its raised mouth; once the tube has
        // swung down it falls straight through to the pool.
        let landing = level(edge.b)
        if (edge.tipper !== undefined) {
          const tipper = layout.tippers[edge.tipper], angle = state.tipperAngles[edge.tipper]
          if (angle > 0) landing = Math.max(landing, tipperPoint(tipper, -TIPPER_ARM * 0.8, angle)[2] + TIPPER_RADIUS * 0.4)
        }
        // A falling sheet only contracts a little on its way into the tube's
        // mouth; the rest of it splashes past the rim.
        const gather = edge.tipper !== undefined ? Math.max(-0.35, TIPPER_RADIUS * 2.2 / edge.width - 1) : 0.05
        this.fall(index++, end[0], end[1], edge.crest + h, edge.normal, landing, flow, edge.width, edge.tipper !== undefined ? 0.2 : 0.55, gather)
      } else if (edge.kind === 'sill') {
        // Over a step the pools' own surface bends down; only its foot breaks.
        const forward = q >= 0, sign = forward ? 1 : -1
        const lower = level(forward ? edge.b : edge.a), drop = level(forward ? edge.a : edge.b) - lower
        const strength = THREE.MathUtils.smoothstep(Math.abs(q), 0.002, 0.02) * THREE.MathUtils.smoothstep(drop, 0.02, 0.12)
        if (strength > 0.01) {
          const first = edge.points[0], last = edge.points[edge.points.length - 1]
          const length = Math.hypot(last[0] - first[0], last[1] - first[1]) || 1, half = edge.width * 0.48 / length
          this.land((first[0] + last[0]) / 2 + edge.normal[0] * sign * 0.14, (first[1] + last[1]) / 2 + edge.normal[1] * sign * 0.14, lower,
            [(last[0] - first[0]) * half, (last[1] - first[1]) * half], 0.06, strength * (0.3 + drop * 1.5))
        }
      }
    }
    // Each tipper's surge pours from its mouth, back under the spout.
    for (const tipper of layout.tippers) {
      const i = tipper.index, pour = state.tipperPours[i], angle = state.tipperAngles[i]
      const [x, y, z] = tipperPoint(tipper, -TIPPER_ARM, angle, -TIPPER_RADIUS * 0.6)
      const strength = THREE.MathUtils.smoothstep(pour, 0, 0.008)
      const back: [number, number] = [-tipper.direction[0], -tipper.direction[1]]
      const { drop, ...at } = this.pour(index++, { x, y, z, way: back, out: 0.35, down: 0.6, level: level(tipper.pool), width: TIPPER_RADIUS * 1.7, thickness: TIPPER_RADIUS * 0.7, gather: 0.2, strength })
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
        const foot = this.below(x, y, z, way, out, i, level(scoop.pool)), width = scoop.width * 0.94
        const { drop, ...at } = this.pour(index++, {
          x, y, z, way, out, level: foot.level, width, thickness: Math.max(0.012, depth), gather: Math.min(0.02, foot.room * 0.88 / width - 1), strength: THREE.MathUtils.smoothstep(depth, 0.001, 0.012), lip: [run, head - depth],
        })
        this.land(at.x, at.y, at.z, [-dy * scoop.width * 0.42, dx * scoop.width * 0.42], 0.09, at.strength * (0.35 + drop * 0.7))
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
        const pour = noriaPour(lift)
        const back: [number, number] = [-lift.direction[0], -lift.direction[1]]
        const at = this.pour(index++, { x: pour.x, y: pour.y, z: pour.z, way: back, out: 0.3, down: 0.4, level: first[2] + 0.02, width: 0.2, thickness: 0.06, gather: 0.15, strength: THREE.MathUtils.smoothstep(load, 0, 0.02) })
        this.land(at.x, at.y, at.z, [0, 0], 0.12, at.strength * Math.min(1, load * 20))
      }
      const dx = last[0] - before[0], dy = last[1] - before[1], l = Math.hypot(dx, dy) || 1
      // Leaving the open end the stream pulls in from the walls and aerates.
      const way: [number, number] = [dx / l, dy / l], z = last[2] + openDepth(arriving, width)
      const foot = this.below(last[0], last[1], z, way, openSpeed(arriving, width), -1, level(edge.b))
      this.fall(index++, last[0], last[1], z, way, foot.level, arriving, width, 0.65, Math.min(-0.16, foot.room * 0.88 / width - 1))
    })
    for (const siphon of layout.siphons) {
      const edge = layout.edges[siphon.edge], q = Math.max(0, state.discharge[edge.index])
      const outlet = siphon.path[siphon.path.length - 1]
      // A full-bore jet straight down out of the pipe mouth.
      const jet = this.pour(index++, { x: outlet[0], y: outlet[1], z: outlet[2] + 0.01, way: edge.normal, out: 0, down: 1.6, level: level(edge.b), width: siphon.diameter * 0.8, thickness: siphon.diameter * 0.8, gather: 0.1, aeration: 0.7, strength: THREE.MathUtils.smoothstep(q, 0, 0.02) })
      this.land(jet.x, jet.y, jet.z, [0, 0], siphon.diameter * 0.9, jet.strength * Math.min(1, q * 5))
    }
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
