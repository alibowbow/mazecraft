import * as THREE from 'three'
import type { GardenLayout } from './layout'
import type { GardenState } from './simulation'
import { criticalDepth, sourceMouth } from './geometry'
import { TIPPER_ARM, TIPPER_RADIUS, tipperPoint } from './mechanics'
import { noriaPour } from './devices'
import { GATE_STATE, PROFILE_SAMPLES, SCOOP_STATE, transportEdges } from './simulation'
import { GATE_BUCKET_DEPTH, GATE_BUCKET_REACH } from './mechanics'
import { Tray, pailShape, seesawShape } from './physics/chain'
import { createCurtainMaterial, createDropletMaterial, MAX_IMPACTS, type CurtainUniforms, type GardenUniforms } from './materials'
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

interface Curtain {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshPhysicalMaterial>
  uniforms: CurtainUniforms
}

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
  private readonly curtains: Curtain[] = []
  private readonly geometry = new THREE.PlaneGeometry(1, 1, 14, 36)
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
    // Two for the source, one per spout and tipper; chutes and siphons have
    // their outfall, lifts the pour into their trough as well.
    const perEdge = { spout: 1, chute: 1, lift: 2, siphon: 1, sill: 0, drain: 0 }
    this.trays = layout.scoops.map(scoop => (scoop.kind === 'pail' ? pailShape : seesawShape)(scoop.size, scoop.width).trays.map(section => new Tray(section, scoop.width)))
    // A gate spills into its bucket, which leaks; a scoop may pour over either lip.
    const count = 2 + layout.tippers.length + layout.gates.length * 2 + layout.scoops.length * 2 + layout.edges.reduce((sum, edge) => sum + perEdge[edge.kind], 0)
    for (let i = 0; i < count; i++) {
      const { material, uniforms: own } = createCurtainMaterial(uniforms)
      own.uSeed.value = i * 0.381966 % 1
      const mesh = new THREE.Mesh(this.geometry, material)
      mesh.frustumCulled = false
      mesh.renderOrder = 5
      mesh.visible = false
      this.group.add(mesh)
      this.curtains.push({ mesh, uniforms: own })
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

  private sheet(index: number, start: THREE.Vector3, direction: readonly [number, number], reach: number, drop: number,
    width: number, flare: number, strength: number, aeration: number, speed: number, thickness = 0.02): void {
    const curtain = this.curtains[index]
    const visible = strength > 0.002 && reach + drop > 0.01
    curtain.mesh.visible = visible
    if (!visible) return
    const u = curtain.uniforms
    u.uStart.value.copy(start)
    u.uDirection.value.set(direction[0], direction[1])
    u.uReach.value = reach; u.uDrop.value = Math.max(0.001, drop)
    u.uWidth.value = width; u.uFlare.value = flare
    u.uStrength.value = strength; u.uAeration.value = aeration
    // Lip thickness and speed: the sheet thins as it accelerates (q = h·v).
    u.uThickness.value = THREE.MathUtils.clamp(thickness, 0.004, OPEN_DEPTH); u.uSpeed.value = Math.max(0.2, speed)
  }

  /** A free fall from a lip whose water stands at `z` with horizontal speed `v`, onto `level`. */
  private fall(index: number, x: number, y: number, z: number, direction: readonly [number, number], level: number,
    q: number, width: number, aeration: number, flare = 0.05): void {
    const drop = Math.max(0, z - level)
    const velocity = openSpeed(q, width), reach = velocity * Math.sqrt(2 * drop / G)
    const strength = running(q)
    this.sheet(index, new THREE.Vector3(x, y, z), direction, reach, drop, width * 0.99, flare, strength, aeration, velocity, openDepth(q, width))
    if (strength > 0.002 && drop > 0.03) {
      const half = width * (1 + flare) * 0.46
      this.land(x + direction[0] * reach, y + direction[1] * reach, level, [-direction[1] * half, direction[0] * half], 0.07 + 0.08 * Math.min(1, drop), strength * (0.4 + drop))
    }
  }

  /** What water falling past (x, y) from `z` meets first: a tipping vessel's water, or the pool. */
  private below(x: number, y: number, z: number, except: number, state: GardenState, level: number): number {
    let highest = level
    this.layout.scoops.forEach((scoop, i) => {
      if (i === except || scoop.z >= z) return
      const px = x - scoop.at[0], py = y - scoop.at[1], along = px * scoop.direction[0] + py * scoop.direction[1], across = py * scoop.direction[0] - px * scoop.direction[1]
      const [back, fore, foot] = scoop.kind === 'pail' ? [-0.24, 0.4, 0] : [-0.68, 0.68, 0.32]
      if (Math.abs(across) > scoop.width / 2 || along < back * scoop.size || along > fore * scoop.size) return
      if (scoop.kind === 'pail' && state.scoops[i * SCOOP_STATE] > 0.8) return
      highest = Math.max(highest, scoop.z + foot * scoop.size)
    })
    return highest
  }

  private land(x: number, y: number, z: number, [halfX, halfY]: readonly [number, number], radius: number, strength: number): void {
    if (strength > 0.01) this.targets.push({ x, y, z, halfX, halfY, radius, strength: Math.min(1, strength) })
  }

  /** The falls carry the pools' water: the same colour through the same thickness. */
  setTint(color: THREE.Color, distance: number): void {
    for (const { uniforms } of this.curtains) { uniforms.uCurtainTint.value.copy(color); uniforms.uCurtainDepth.value = distance }
  }

  /** Spray is lit by the open sky: the mood's white. */
  setLight(color: THREE.Color): void { this.dropletMaterial.color.copy(color) }

  update(state: GardenState, inflow: boolean): void {
    this.targets.length = 0
    const { layout } = this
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
    // The source's jet drops from its brass mouth into the channel below it.
    const mouth = sourceMouth(layout), h0 = openDepth(q0, source.width)
    this.sheet(index++, new THREE.Vector3(mouth.x, mouth.y, mouth.z - 0.01), source.direction, 0.12, mouth.z - source.lipZ - h0, Math.min(0.16, source.width * 0.4), 0.25, running(q0), 0.5, 0.8, 0.05)
    this.land(mouth.x + source.direction[0] * 0.12, mouth.y + source.direction[1] * 0.12, source.lipZ + h0, [0, 0], 0.09, running(q0) * 0.4)
    this.fall(index++, source.lip[0], source.lip[1], source.lipZ + h0, source.direction, level(source.pool), q0, source.width, 0.5)
    for (const edge of layout.edges) {
      const q = state.discharge[edge.index]
      if (edge.kind === 'spout') {
        const flow = Math.max(0, q), h = openDepth(flow, edge.width), end = edge.lipEnd!
        if (edge.chain) {
          // Down a rain chain: a thin, aerated trickle from cup to cup.
          const x = end[0] + edge.normal[0] * 0.05, y = end[1] + edge.normal[1] * 0.05
          const strength = running(flow)
          this.sheet(index++, new THREE.Vector3(x, y, edge.crest - 0.02), edge.normal, 0.001, Math.max(0, edge.crest - level(edge.b)), 0.07, 0, strength, 0.85, 0.5, 0.02)
          this.land(x, y, level(edge.b), [0, 0], 0.08, strength * 0.4)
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
      const lower = level(tipper.pool), drop = Math.max(0, z - lower)
      const reach = 0.04 + Math.min(0.9, pour / (TIPPER_RADIUS * 2 * 0.06)) * 0.02
      this.sheet(index++, new THREE.Vector3(x, y, z), back, reach, drop, TIPPER_RADIUS * 1.7, 0.35, strength, 0.55, 1.2, TIPPER_RADIUS * 0.4)
      this.land(x + back[0] * reach, y + back[1] * reach, lower, [-back[1] * 0.1, back[0] * 0.1], 0.12, strength * (0.5 + drop))
    }
    for (const gate of layout.gates) {
      const [lift, load, , over] = state.gates.subarray(gate.index * GATE_STATE, gate.index * GATE_STATE + GATE_STATE)
      const strength = THREE.MathUtils.smoothstep(over, 0, 0.006), out = GATE_BUCKET_REACH - 0.06, [dx, dy] = gate.direction
      const bottom = gate.bucketTop - lift - GATE_BUCKET_DEPTH, surface = bottom + GATE_BUCKET_DEPTH * load
      const tip = new THREE.Vector3(gate.at[0] + dx * out, gate.at[1] + dy * out, gate.crest + gate.blade + lift - 0.03)
      this.sheet(index++, tip, gate.direction, 0.05, Math.max(0, tip.z - surface), 0.16, -0.2, strength, 0.35, 0.6, 0.02)
      const leak = THREE.MathUtils.smoothstep(load, 0.02, 0.25)
      this.sheet(index++, new THREE.Vector3(gate.bucket[0], gate.bucket[1], bottom), gate.direction, 0.01, 0.22, 0.035, 0.1, leak * 0.8, 0.4, 0.8, 0.02)
    }
    layout.scoops.forEach((scoop, i) => {
      const angle = state.scoops[i * SCOOP_STATE], trays = this.trays[i], [dx, dy] = scoop.direction
      for (const side of [0, 1]) {
        const k = side ? trays.length - 1 : 0, tray = trays[k], sign = side ? 1 : -1
        tray.volume = state.scoops[i * SCOOP_STATE + 1 + k]
        tray.turn(angle); tray.settle()
        // Critical flow over the lip, as the physics pours it.
        const head = tray.head(side), depth = head * 2 / 3, edge = tray.span()[side]
        // The sheet leaves the level surface at the vessel's mouth and just clears the lip.
        const run = Math.max(0, (tray.lips[side * 2] - edge) * sign), speed = Math.min(1.6, Math.max(0.35, Math.sqrt(G * depth), run * Math.sqrt(G / Math.max(0.01, 2 * head))))
        const x = scoop.at[0] + dx * edge, y = scoop.at[1] + dy * edge, z = scoop.z + tray.level
        const landing = this.below(x + dx * sign * (run + 0.2), y + dy * sign * (run + 0.2), z, i, state, level(scoop.pool))
        const drop = Math.max(0, z - landing), reach = speed * Math.sqrt(2 * drop / G), strength = THREE.MathUtils.smoothstep(depth, 0.001, 0.012)
        const way: [number, number] = [dx * sign, dy * sign]
        this.sheet(index++, new THREE.Vector3(x, y, z), way, reach, drop, scoop.width * 0.94, 0.04, strength, 0.5, speed, Math.max(0.012, depth))
        this.land(x + way[0] * reach, y + way[1] * reach, landing, [-dy * scoop.width * 0.44, dx * scoop.width * 0.44], 0.09, strength * (0.35 + drop * 0.7))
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
        this.sheet(index++, new THREE.Vector3(pour.x, pour.y, pour.z), back, 0.06, Math.max(0, pour.z - first[2] - 0.02),
          0.2, 0.15, THREE.MathUtils.smoothstep(load, 0, 0.02), 0.5, 1.0, 0.04)
        if (load > 0.005) this.land(pour.x, pour.y, first[2] + 0.02, [0, 0], 0.12, load * 20)
      }
      const dx = last[0] - before[0], dy = last[1] - before[1], l = Math.hypot(dx, dy) || 1
      // Leaving the open end the stream pulls in from the walls and aerates.
      this.fall(index++, last[0], last[1], last[2] + openDepth(arriving, width), [dx / l, dy / l], this.below(last[0] + dx / l * 0.1, last[1] + dy / l * 0.1, last[2], -1, state, level(edge.b)), arriving, width, 0.65, -0.16)
    })
    for (const siphon of layout.siphons) {
      const edge = layout.edges[siphon.edge], q = Math.max(0, state.discharge[edge.index])
      const outlet = siphon.path[siphon.path.length - 1]
      // A full-bore jet straight down out of the pipe mouth.
      this.sheet(index++, new THREE.Vector3(outlet[0], outlet[1], outlet[2]), edge.normal, 0.02, Math.max(0, outlet[2] - level(edge.b)),
        siphon.diameter * 0.6, 0.3, THREE.MathUtils.smoothstep(q, 0, 0.02), 0.7, 1.6, siphon.diameter * 0.35)
      if (q > 0.01) this.land(outlet[0], outlet[1], level(edge.b), [0, 0], siphon.diameter * 0.9, q * 5)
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
    for (const curtain of this.curtains) curtain.mesh.material.dispose()
    this.dropletGeometry.dispose(); this.dropletMaterial.dispose(); this.droplets.dispose()
    this.group.clear()
  }
}
