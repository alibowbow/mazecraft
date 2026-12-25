import * as THREE from 'three'
import { type Edge, type GardenLayout, type Lift, type Tipper, type Wheel } from './layout'
import type { GardenState } from './simulation'
import { CHANNEL_WALL } from './geometry'
import { createAgedMaterial, writeHeight } from './materials'
import { NORIA_POTS, NORIA_SPILL, SCREW_PITCH } from './physics/world'
import { Tray } from './physics/chain'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { board, createWoodMaterial, grained, merged, post, strut } from './timber'
import { TIPPER_ARM, TIPPER_MOUTH_DROP, TIPPER_MOUTH_REACH, TIPPER_RADIUS, TIPPER_REST, TIPPER_TAIL, paddleCount } from './mechanics'

interface Part { group: THREE.Group; pivot: THREE.Object3D }

/** The notch a rain chain's water leaves its spout through (m). */
export const CHAIN_NOTCH = 0.15

/** The screw's trough outside and inside, the flights turning in it and their shaft (m, from the lift's radius). */
const screwRadii = (radius: number) => ({ outer: radius + 0.05, inner: radius + 0.022, flight: radius + 0.014, shaft: radius * 0.2 })

/**
 * The water an inclined screw carries between two flights, in the screw's
 * local frame: x up the axis, from where the lower flight crosses the bottom
 * of the trough. All there is to see of it is its level surface, bounded by
 * the trough's wall, the lower flight's helicoid and the shaft.
 */
export class ScrewPocket {
  /** Heights (m, square to the ground) of the lowest point of a pocket, and of the brim: the trough's edge, where the flight first dips below it. */
  readonly bottom: number
  readonly brim: number
  private readonly sin: number
  private readonly cos: number
  /** Volume (m³) up to each of the levels between those two. */
  private readonly volumes: number[] = []

  constructor(readonly radius: number, readonly shaft: number, readonly pitch: number, incline: number, readonly steps = 40) {
    this.sin = Math.sin(incline); this.cos = Math.cos(incline)
    this.brim = -pitch / 4 * this.sin
    let bottom = Infinity
    for (let k = 0; k <= 96; k++) { const phi = -Math.PI * k / 96; bottom = Math.min(bottom, this.flight(phi) * this.sin + radius * Math.sin(phi) * this.cos) }
    this.bottom = bottom
    for (let k = 0; k <= steps; k++) this.volumes.push(this.volume(this.level(k)))
  }

  /** Where the lower flight stands at an angle about the axis (−π to 0 across the bottom of the trough): a hair ahead of the sheet, which would else show the water's edge through. */
  private flight(phi: number): number { return this.pitch * (phi / (2 * Math.PI) + 0.25) + 0.005 }

  level(step: number): number { return this.bottom + (this.brim - this.bottom) * step / this.steps }

  /** Least radius under water at an angle about the axis. */
  private reach(phi: number, level: number): number {
    const over = this.flight(phi) * this.sin - level
    return Math.max(this.shaft, over <= 0 ? 0 : over / Math.max(1e-9, -Math.sin(phi) * this.cos))
  }

  volume(level: number): number {
    const across = 24, around = 72, da = Math.PI / around
    let sum = 0
    for (let k = 0; k < around; k++) {
      const phi = -Math.PI + (k + 0.5) * da, from = this.reach(phi, level), dr = (this.radius - from) / across
      if (dr > 0) for (let m = 0; m < across; m++) {
        const r = from + (m + 0.5) * dr
        sum += Math.max(0, (level - r * Math.sin(phi) * this.cos) / this.sin - this.flight(phi)) * r * dr * da
      }
    }
    return sum
  }

  /**
   * The step that shows a pocket so full (0–1), `room` before the open end of
   * the trough, over whose bottom the water can stand no higher.
   */
  step(fill: number, room: number): number {
    const wanted = Math.min(1, fill) * this.volumes[this.steps]
    let step = 0
    while (step < this.steps && this.volumes[step] < wanted) step++
    const lip = (room * this.sin - this.radius * this.cos - this.bottom) / (this.brim - this.bottom) * this.steps
    return Math.max(0, Math.min(step, Math.floor(lip)))
  }

  /** The level surface at a step: along each ray from the axis it runs from the flight, or the shaft, to the wall. */
  surface(step: number): THREE.BufferGeometry {
    const level = this.level(step), around = 72, positions: number[] = [], index: number[] = []
    // The rays on which the flight meets the water just at the wall.
    const wet = (phi: number) => this.reach(phi, level) < this.radius
    let middle = -Math.PI / 2, depth = -Infinity
    for (let k = 1; k < 96; k++) { const phi = -Math.PI * k / 96, d = this.radius - this.reach(phi, level); if (d > depth) { depth = d; middle = phi } }
    const edge = (dry: number) => { let a = middle, b = dry; for (let n = 0; n < 30; n++) { const c = (a + b) / 2; if (wet(c)) a = c; else b = c } return a }
    const first = edge(-Math.PI), last = edge(0)
    for (let k = 0; k <= around; k++) {
      const phi = first + (last - first) * k / around
      for (const r of [Math.min(this.radius, this.reach(phi, level)), this.radius]) positions.push((level - r * Math.sin(phi) * this.cos) / this.sin, Math.cos(phi) * r, Math.sin(phi) * r)
      if (k < around) { const b = k * 2; index.push(b, b + 1, b + 2, b + 2, b + 1, b + 3) }
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(positions.map((_, i) => [this.sin, 0, this.cos][i % 3]), 3))
    geometry.setIndex(index)
    return geometry
  }
}

/** An open half-pipe along x, from 0 to `length`: one closed skin with rounded rims and cut ends. */
function halfPipe(outer: number, inner: number, length: number): THREE.BufferGeometry {
  const arc = 40, round = 8, middle = (outer + inner) / 2, half = (outer - inner) / 2
  const section: [number, number, number, number][] = []
  const turn = (y: number, z: number, radius: number, from: number, to: number, steps: number, way: number) => {
    for (let k = 0; k <= steps; k++) { const a = from + (to - from) * k / steps, c = Math.cos(a), s = Math.sin(a); section.push([y + c * radius, z + s * radius, c * way, s * way]) }
  }
  turn(0, 0, outer, -Math.PI, 0, arc, 1)
  turn(middle, 0, half, 0, Math.PI, round, 1)
  turn(0, 0, inner, 0, -Math.PI, arc, -1)
  turn(-middle, 0, half, 0, Math.PI, round, 1)
  const positions: number[] = [], normals: number[] = [], index: number[] = [], n = section.length
  for (const x of [0, length]) for (const [y, z, ny, nz] of section) { positions.push(x, y, z); normals.push(0, ny, nz) }
  for (let k = 0; k < n; k++) { const next = (k + 1) % n; index.push(k, next, k + n, next, next + n, k + n) }
  const cut = THREE.ShapeUtils.triangulateShape(section.map(([y, z]) => new THREE.Vector2(y, z)), [])
  for (const [end, x] of [0, length].entries()) {
    const base = positions.length / 3
    for (const [y, z] of section) { positions.push(x, y, z); normals.push(end ? 1 : -1, 0, 0) }
    for (const [a, b, c] of cut) index.push(base + a, base + (end ? b : c), base + (end ? c : b))
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setIndex(index)
  return geometry
}

/**
 * A wooden ring about the y axis is joined from curved pieces: the grain
 * follows it round, and changes at each joint.
 */
function felloe(ring: THREE.BufferGeometry, pieces: number, seed: number): THREE.BufferGeometry {
  const geometry = ring.index ? ring.toNonIndexed() : ring
  grained(geometry, seed, (x, y, z) => [Math.atan2(z, x), Math.hypot(x, z), y])
  const grain = geometry.getAttribute('aGrain') as THREE.BufferAttribute
  for (let i = 0; i < grain.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map(k => grain.getX(i + k)), wrap = Math.max(a, b, c) - Math.min(a, b, c) > Math.PI
    const angles = [a, b, c].map(v => wrap && v < 0 ? v + Math.PI * 2 : v)
    const piece = Math.floor(((angles[0] + angles[1] + angles[2]) / 3 / (Math.PI * 2) + 1) * pieces) % pieces
    angles.forEach((v, k) => grain.setXYZW(i + k, v * grain.getY(i + k), grain.getY(i + k), grain.getZ(i + k), seed + piece * 0.41))
  }
  return geometry
}

const NORIA_BUCKETS = NORIA_POTS

/**
 * A noria's pot hangs on a pin beside the wheel's rim, so it rides up level
 * and full. In the plane it swings in, from the pin (m): half its width at
 * the rim and at the foot, how far it stands over and under the pin, and its
 * walls; then the crank with the roller that tips it, how far the pin sits
 * inside the wheel's radius, and where the pot starts and how long it is
 * along the axle.
 */
const POT = { rim: 0.16, foot: 0.115, up: 0.11, down: 0.12, wall: 0.02, crank: 0.1, inset: 0.12, from: 0.03, reach: 0.3 }
const POT_INSIDE: readonly (readonly [number, number])[] = [[POT.wall - POT.rim, POT.up], [POT.wall - POT.foot, POT.wall - POT.down], [POT.foot - POT.wall, POT.wall - POT.down], [POT.rim - POT.wall, POT.up]]
/** The trip rail turns a pot this far over (rad), between these two points of its round past the top of the wheel (rad). */
const POT_TIP = 1.83, TIP_FROM = -0.24, TIP_TO = 0.06

/**
 * How far a pot leans over towards where it is going (rad), `past` the top of
 * the wheel (rad): its roller runs up the trip rail, drops off the end, and
 * the empty pot swings out on its pin.
 */
export function potTilt(past: number): number {
  const up = (past - TIP_FROM) / (TIP_TO - TIP_FROM), free = past - TIP_TO
  if (up <= 0) return 0
  return POT_TIP * (up < 1 ? up * up * (3 - 2 * up) : Math.exp(-6 * free) * (Math.cos(9 * free) + Math.sin(9 * free) * 6 / 9))
}

/** A point of a pot (x, z from its pin) in the wheel's own plane, when the pot is `past` the top. */
function potPoint(radius: number, past: number, x: number, z: number): [number, number] {
  const pin = radius - POT.inset, tilt = potTilt(past), cos = Math.cos(tilt), sin = Math.sin(tilt)
  return [x * cos - z * sin - Math.sin(past) * pin, x * sin + z * cos + Math.cos(past) * pin]
}

/** Angle past the top of the wheel of pot `k` (−π to π), for a wheel turned to `angle` as it is drawn. */
const pastTop = (k: number, angle: number) => {
  const turn = (k / NORIA_BUCKETS - angle / (Math.PI * 2)) % 1
  return ((turn + 1) % 1 - 0.5) * Math.PI * 2
}

interface Noria extends Part {
  water: THREE.Mesh[]
  screw?: { count: number; length: number; pocket: ScrewPocket; surfaces: THREE.BufferGeometry[] }
  /** The pots and their fittings, the middle of the row along the axle, and the inside of one, to stand the water in. */
  pots?: { parts: THREE.InstancedMesh[]; middle: number; tray: Tray; full: number }
}

/** Radius of the roller on a pot's crank (m). */
const ROLLER = 0.016
/** Axle offset of the A-frames from each face of the wheel, clear of the pots and their rollers. */
const NORIA_FRAME = 0.45
/** Which face of a noria the trough, and so the row of pots, is on. */
const noriaSide = ({ path: [start], center, direction }: Lift) => Math.sign((start[1] - center[1]) * direction[0] - (start[0] - center[0]) * direction[1]) || 1

/**
 * Where a lift hands its water on: a screw over the bottom of its trough's
 * open end, a noria over the lip of the pot that is pouring. `runs` tells
 * whether one is, with the wheel turned to `angle`; without an angle it is
 * the middle of the lip's way over the trough.
 */
export function noriaPour(lift: Lift, angle?: number): { x: number; y: number; z: number; runs: boolean } {
  const [dx, dy] = lift.direction
  if (lift.kind === 'screw') {
    const length = lift.length ?? 4, incline = lift.incline ?? 0.5, { inner } = screwRadii(lift.radius)
    const run = length * Math.cos(incline) + inner * Math.sin(incline)
    return { x: lift.center[0] + dx * run, y: lift.center[1] + dy * run, z: lift.hub + length * Math.sin(incline) - inner * Math.cos(incline), runs: true }
  }
  let past = -0.04
  if (angle !== undefined) { past = Infinity; for (let k = 0; k < NORIA_BUCKETS; k++) { const at = pastTop(k, angle); if (Math.abs(at) < Math.abs(past)) past = at } }
  const [x, z] = potPoint(lift.radius, past, -POT.rim, POT.up), across = noriaSide(lift) * (lift.width / 2 + POT.from + POT.reach / 2)
  return { x: lift.center[0] + dx * x - dy * across, y: lift.center[1] + dy * x + dx * across, z: lift.hub + z, runs: past > -NORIA_SPILL && past < TIP_TO }
}

/** Whether a noria stands where a tipping tube's posts would go. */
export function hangsOverWheel(layout: GardenLayout, tipper: Tipper): boolean {
  return layout.lifts.some(({ kind, pool, center, direction: [dx, dy], radius }) => kind !== 'screw' && pool === tipper.pool
    && Math.abs((tipper.pivot[0] - center[0]) * dx + (tipper.pivot[1] - center[1]) * dy) < radius + 0.15)
}

/**
 * The garden's machinery: bamboo tipping tubes (shishi-odoshi) that swing
 * with the simulated load, and paddle wheels whose speed follows the flow
 * that drives them.
 */
export class GardenDevices {
  readonly group = new THREE.Group()
  private readonly tippers: Part[] = []
  private readonly wheels: (Part & { spin: number; angle: number })[] = []
  private readonly norias: Noria[] = []
  private readonly geometries: THREE.BufferGeometry[] = []
  /** Flights rolled from bronze sheet. */
  private readonly flightMaterial = createAgedMaterial('#e8d5b0', '#cdb084', { metalness: 1, roughness: 0.48, side: THREE.DoubleSide })
  /** The level surface of the water in a pot; scaled and moved every frame. */
  private readonly potWater = new THREE.PlaneGeometry(1, 1)
  private readonly instanced: THREE.InstancedMesh[] = []
  private readonly bamboo = createWoodMaterial('#dccf96', '#b5a565', 14, { roughness: 0.42, clearcoat: 0.35, clearcoatRoughness: 0.3 })
  private readonly teak = createWoodMaterial('#cdb08c', '#9a7a5a', 95, { roughness: 0.62 })
  private readonly place = new THREE.Matrix4()
  private previousTime: number | null = null
  /** Set whenever a part moved, so the caller can refresh the shadows. */
  moved = false

  constructor(private readonly layout: GardenLayout, private readonly stone: THREE.Material, private readonly brass: THREE.Material, private readonly water: THREE.Material) {
    this.group.name = 'garden-machinery'
    for (const tipper of layout.tippers) this.tippers.push(this.buildTipper(tipper))
    for (const wheel of layout.wheels) this.wheels.push({ ...this.buildWheel(wheel), spin: 0, angle: wheel.index * 0.7 })
    for (const lift of layout.lifts) this.norias.push(lift.kind === 'screw' ? this.buildScrew(lift) : this.buildNoria(lift))
    for (const edge of layout.edges) if (edge.chain) this.buildChain(edge)
  }

  private mesh(geometry: THREE.BufferGeometry, material: THREE.Material, parent: THREE.Object3D, name: string): THREE.Mesh {
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = name; mesh.castShadow = true; mesh.receiveShadow = true
    this.geometries.push(geometry)
    parent.add(mesh)
    return mesh
  }

  private buildTipper(tipper: Tipper): Part {
    const group = new THREE.Group()
    group.name = `garden-tipper-${tipper.index}`
    group.position.set(tipper.pivot[0], tipper.pivot[1], tipper.pivotZ)
    group.rotation.z = Math.atan2(tipper.direction[1], tipper.direction[0])
    const pivot = new THREE.Group()
    group.add(pivot)
    // Bamboo tube along local x: open mouth at -ARM, node-closed end at +TAIL.
    const length = TIPPER_ARM + TIPPER_TAIL
    const tube = new THREE.CylinderGeometry(TIPPER_RADIUS, TIPPER_RADIUS * 1.04, length, 28, 1, true)
    tube.rotateZ(Math.PI / 2)
    tube.translate((TIPPER_TAIL - TIPPER_ARM) / 2, 0, 0)
    const inner = new THREE.CylinderGeometry(TIPPER_RADIUS * 0.86, TIPPER_RADIUS * 0.86, length * 0.98, 28, 1, true)
    inner.rotateZ(Math.PI / 2)
    inner.translate((TIPPER_TAIL - TIPPER_ARM) / 2, 0, 0)
    // Inner wall faces inward: reverse its winding.
    if (inner.index) inner.setIndex(Array.from(inner.index.array).reverse())
    const normals = inner.getAttribute('normal')
    for (let i = 0; i < normals.count; i++) normals.setXYZ(i, -normals.getX(i), -normals.getY(i), -normals.getZ(i))
    const lip = new THREE.RingGeometry(TIPPER_RADIUS * 0.86, TIPPER_RADIUS, 28)
    lip.rotateY(-Math.PI / 2)
    lip.translate(-TIPPER_ARM, 0, 0)
    const cap = new THREE.CircleGeometry(TIPPER_RADIUS * 1.04, 28)
    cap.rotateY(Math.PI / 2)
    cap.translate(TIPPER_TAIL, 0, 0)
    const nodes = [-TIPPER_ARM * 0.35, TIPPER_TAIL * 0.55].map(x => {
      const node = new THREE.TorusGeometry(TIPPER_RADIUS * 1.03, 0.011, 8, 28)
      node.rotateY(Math.PI / 2)
      node.translate(x, 0, 0)
      return node
    })
    const culm = (x: number, y: number, z: number): [number, number, number] => [x, Math.atan2(y, z) * 0.05, Math.hypot(y, z)]
    // The closed end is a cut node: plain across, where the culm's fibres run along.
    const cut = (x: number, y: number, z: number): [number, number, number] => [x, y * 0.3, z * 0.3]
    this.mesh(merged([tube, inner, lip, cap, ...nodes].map((part, k) => grained(part, k > 3 ? 0.93 : 0.31, k === 3 ? cut : culm))), this.bamboo, pivot, 'garden-tipper-tube')
    // Brass axle through two stone posts standing on the bed.
    const span = TIPPER_RADIUS + 0.09
    const axle = new THREE.CylinderGeometry(0.016, 0.016, span * 2 + 0.1, 12)
    this.mesh(axle, this.brass, group, 'garden-tipper-axle')
    const base = tipper.base - tipper.pivotZ
    const [tx, , tz] = [TIPPER_TAIL * 0.8 * Math.cos(TIPPER_REST), 0, -TIPPER_TAIL * 0.8 * Math.sin(TIPPER_REST) - TIPPER_RADIUS]
    if (hangsOverWheel(this.layout, tipper)) {
      // No room for posts over a great wheel: two brackets off the spout carry the axle and the bar the tail knocks on.
      const lip = -TIPPER_MOUTH_REACH - TIPPER_ARM * Math.cos(TIPPER_REST) - 0.1, under = TIPPER_MOUTH_DROP + TIPPER_ARM * Math.sin(TIPPER_REST) - 0.05
      const arms = [-span, span].flatMap(y => [
        strut(new THREE.Vector3(lip, y, under), new THREE.Vector3(0, y, 0), 0.035),
        strut(new THREE.Vector3(0, y, 0), new THREE.Vector3(tx, y, tz - 0.02), 0.035),
      ])
      this.mesh(merged([...arms, strut(new THREE.Vector3(tx, -span - 0.02, tz - 0.02), new THREE.Vector3(tx, span + 0.02, tz - 0.02), 0.035)]), this.brass, group, 'garden-tipper-brackets')
      this.group.add(group)
      return { group, pivot }
    }
    this.mesh(merged([post(0, -span, base, 0.05), post(0, span, base, 0.05)]), this.stone, group, 'garden-tipper-posts')
    // The closed end rests (and knocks) on a small stone post.
    const stone = new THREE.CylinderGeometry(0.05, 0.06, Math.max(0.02, tz - base), 16)
    stone.rotateX(Math.PI / 2)
    stone.translate(tx, 0, (tz + base) / 2)
    this.mesh(stone, this.stone, group, 'garden-tipper-rest')
    this.group.add(group)
    return { group, pivot }
  }

  private buildWheel(wheel: Wheel): Part {
    const group = new THREE.Group()
    group.name = `garden-wheel-${wheel.index}`
    group.position.set(wheel.center[0], wheel.center[1], wheel.z)
    group.rotation.z = Math.atan2(wheel.direction[1], wheel.direction[0])
    const pivot = new THREE.Group()
    group.add(pivot)
    const r = wheel.radius, w = wheel.width, count = paddleCount(wheel), { span } = wheel, foot = wheel.base - wheel.z
    const wood: THREE.BufferGeometry[] = []
    if (wheel.overshot) {
      // Side shrouds: a solid annulus each side, joined to the hub by spokes, close the buckets.
      for (const side of [-1, 1]) {
        for (const face of [-1, 1]) {
          const shroud = new THREE.RingGeometry(r * 0.58, r, 48)
          shroud.rotateX(face * Math.PI / 2)
          shroud.translate(0, side * w / 2 + face * 0.009, 0)
          wood.push(felloe(shroud, 6, side * 0.23))
        }
        const outer = new THREE.CylinderGeometry(r, r, 0.018, 48, 1, true)
        outer.translate(0, side * w / 2, 0)
        wood.push(felloe(outer, 6, side * 0.23))
        for (let k = 0; k < 3; k++) {
          const spoke = board(r * 1.2, 0.024, 0.03, k * 0.37 + side * 0.11)
          spoke.rotateY(k / 3 * Math.PI)
          spoke.translate(0, side * w / 2, 0)
          wood.push(spoke)
        }
      }
      for (let k = 0; k < count; k++) {
        // Shallow buckets: the boards lean into the flow.
        const bucket = board(0.022, w, r * 0.5, k * 0.618)
        bucket.rotateY(0.35)
        bucket.translate(0, 0, r * 0.74)
        bucket.rotateY(k / count * Math.PI * 2)
        wood.push(bucket)
      }
    } else {
      // An open wheel: slim felloes each side, an arm to every paddle, and
      // boards that leave the middle free for what floats through.
      for (const side of [-1, 1]) for (const [radius, size] of [[r * 0.93, 0.02], [r * 0.6, 0.012]]) {
        const hoop = new THREE.TorusGeometry(radius, size, 8, 56)
        hoop.rotateX(Math.PI / 2)
        hoop.translate(0, side * (w / 2 - 0.05), 0)
        wood.push(felloe(hoop, 6, side * 0.31 + radius))
      }
      for (let k = 0; k < count; k++) {
        const angle = k / count * Math.PI * 2
        for (const side of [-1, 1]) {
          const arm = board(0.03, 0.026, r * 0.95, k * 0.37 + side * 0.11)
          arm.translate(0, side * (w / 2 - 0.05), r * 0.475)
          arm.rotateY(angle)
          wood.push(arm)
        }
        const paddle = board(0.024, w, r * 0.38, k * 0.618)
        paddle.translate(0, 0, r * 0.8)
        paddle.rotateY(angle)
        wood.push(paddle)
      }
    }
    this.mesh(merged(wood), this.teak, pivot, 'garden-wheel-paddles')
    const hub = new THREE.CylinderGeometry(wheel.overshot ? 0.045 : 0.03, wheel.overshot ? 0.045 : 0.03, w + 0.04, 16)
    const caps = wheel.overshot ? [] : [-1, 1].map(side => {
      const cap = new THREE.CylinderGeometry(0.06, 0.06, 0.05, 20)
      cap.translate(0, side * (w / 2 - 0.05), 0)
      return cap
    })
    const axle = new THREE.CylinderGeometry(0.018, 0.018, span * 2 + 0.08, 12)
    this.mesh(merged([hub, axle, ...caps]), this.brass, pivot, 'garden-wheel-hub')
    // Two posts carry the axle: from the bed under a fall, from the walls beside a gate.
    const size = wheel.overshot ? 0.05 : 0.07
    this.mesh(merged([-1, 1].map(side => post(0, side * span, foot, 0.05, size))), this.stone, group, 'garden-wheel-posts')
    this.group.add(group)
    return { group, pivot }
  }

  /**
   * A great bucket wheel in local frame: x along its plane, y along the axle.
   * Floats between the rims take the sump's current. Pots on pins beside the
   * rim dip at the bottom, ride up on the +x side and are tipped by a rail at
   * the top, into the trough that starts under it.
   */
  private buildNoria(lift: Lift): Noria {
    const group = new THREE.Group()
    group.name = `garden-noria-${lift.index}`
    group.position.set(lift.center[0], lift.center[1], lift.hub)
    const heading = Math.atan2(lift.direction[1], lift.direction[0])
    group.rotation.z = heading
    const pivot = new THREE.Group()
    group.add(pivot)
    const R = lift.radius, w = lift.width
    const side = noriaSide(lift), pins = R - POT.inset
    const wood: THREE.BufferGeometry[] = []
    for (const face of [-1, 1]) {
      for (const radius of [R, R * 0.72]) {
        const rim = new THREE.TorusGeometry(radius, 0.035, 8, 96)
        rim.rotateX(Math.PI / 2)
        rim.translate(0, face * w / 2, 0)
        wood.push(felloe(rim, 12, face * 0.31 + radius))
      }
      for (let k = 0; k < 8; k++) {
        const spoke = board(R * 2, 0.05, 0.06, k * 0.29 + face * 0.17)
        spoke.rotateY(k / 8 * Math.PI)
        spoke.translate(0, face * w / 2, 0)
        wood.push(spoke)
      }
    }
    const place = (geometry: THREE.BufferGeometry, a: number, radius: number) => {
      geometry.rotateY(a)
      geometry.translate(Math.sin(a) * radius, 0, -Math.cos(a) * radius)
      return geometry
    }
    for (let k = 0; k < NORIA_BUCKETS; k++) {
      const a = (k + 0.5) / NORIA_BUCKETS * Math.PI * 2
      // Floats between the rims catch the sump's current.
      const float = board(0.02, w * 0.96, 0.18, k * 0.618)
      float.translate(0, 0, 0.09)
      wood.push(place(float, a, R))
    }
    // The hoop that carries the pins.
    const hoop = new THREE.TorusGeometry(pins, 0.02, 8, 96)
    hoop.rotateX(Math.PI / 2)
    hoop.translate(0, side * w / 2, 0)
    wood.push(felloe(hoop, 12, 0.57))
    this.mesh(merged(wood), this.teak, pivot, 'garden-noria-wheel')
    const middle = side * (w / 2 + POT.from + POT.reach / 2), tray = new Tray(POT_INSIDE, POT.reach - POT.wall * 2)
    tray.turn(0)
    const pots = { parts: this.buildPots(group, side), middle, tray, full: tray.brimful() }
    this.buildTripRail(lift, group, side)
    const water = Array.from({ length: NORIA_BUCKETS }, () => {
      const mesh = new THREE.Mesh(this.potWater, this.water)
      mesh.name = 'garden-noria-bucket-water'
      mesh.visible = false; mesh.receiveShadow = true; mesh.renderOrder = 4
      group.add(mesh)
      return mesh
    })
    const hub = new THREE.CylinderGeometry(0.12, 0.12, w + 0.12, 24)
    const axle = new THREE.CylinderGeometry(0.045, 0.045, w + 2 * NORIA_FRAME + 0.3, 16)
    this.mesh(merged([hub, axle]), this.brass, pivot, 'garden-noria-hub')
    // Two A-frames standing in the sump carry the axle, outside the pots.
    const frame: THREE.BufferGeometry[] = []
    const base = lift.base - lift.hub
    for (const face of [-1, 1]) {
      const y = face * (w / 2 + NORIA_FRAME), top = new THREE.Vector3(0, y, 0.08)
      frame.push(strut(new THREE.Vector3(-0.75, y, base), top, 0.12), strut(new THREE.Vector3(0.75, y, base), top, 0.12))
      frame.push(strut(new THREE.Vector3(-0.42, y, base * 0.45), new THREE.Vector3(0.42, y, base * 0.45), 0.08))
    }
    this.mesh(merged(frame), this.stone, group, 'garden-noria-frame')
    this.group.add(group)
    return { group, pivot, water, pots }
  }

  /** The pots about their pins, all alike: staved boxes that open a little towards the rim, on brass pins, each with a crank and roller on its outer side. */
  private buildPots(group: THREE.Group, side: number): THREE.InstancedMesh[] {
    const { rim, foot, up, down, wall, crank, reach } = POT, height = up + down, lean = Math.atan2(rim - foot, height)
    const wood: THREE.BufferGeometry[] = []
    for (const s of [-1, 1]) {
      // The long boards and the floor are let in between the two ends.
      const long = board(wall, reach - wall * 2 + 0.004, height / Math.cos(lean) - 0.004, s * 0.29 + 0.4)
      long.translate(-s * wall / 2, 0, 0)
      long.rotateY(s * lean)
      long.translate(s * (rim + foot) / 2, 0, (up - down) / 2)
      const section = new THREE.Shape([[-foot - 0.004, -down], [foot + 0.004, -down], [rim + 0.004, up + 0.004], [-rim - 0.004, up + 0.004]].map(([x, z]) => new THREE.Vector2(x, z)))
      const end = new THREE.ExtrudeGeometry(section, { depth: wall, bevelEnabled: false })
      end.translate(0, 0, -wall / 2)
      end.rotateX(Math.PI / 2)
      end.translate(0, s * (reach - wall) / 2, 0)
      wood.push(long, grained(end, s * 0.21 + 0.7, (x, y, z) => [x, z, y]))
    }
    const floor = board(foot * 2 - 0.01, reach - wall * 2 + 0.004, wall, 0.83)
    floor.translate(0, 0, wall / 2 - down + 0.003)
    wood.push(floor)
    const out = side * (reach / 2 + 0.014), pin = new THREE.CylinderGeometry(0.01, 0.01, POT.from + reach + 0.03, 12)
    pin.translate(0, side * (0.03 - POT.from) / 2, 0)
    const arm = new THREE.CapsuleGeometry(0.009, crank, 4, 10)
    arm.rotateX(Math.PI / 2); arm.translate(0, out, -crank / 2)
    const boss = new THREE.CylinderGeometry(0.024, 0.024, 0.012, 20)
    boss.translate(0, side * (reach / 2 + 0.004), 0)
    const roller = new THREE.CylinderGeometry(ROLLER, ROLLER, 0.026, 20)
    roller.translate(0, out + side * 0.016, -crank)
    return ([[merged(wood), this.teak, 'garden-noria-pots'], [merged([pin, arm, boss, roller]), this.brass, 'garden-noria-pins']] as const).map(([geometry, material, name]) => {
      const mesh = new THREE.InstancedMesh(geometry, material, NORIA_BUCKETS)
      mesh.name = name; mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      this.geometries.push(geometry); this.instanced.push(mesh)
      group.add(mesh)
      return mesh
    })
  }

  /** The rail the pots' rollers run up, exactly along their way, on a post and a stay from the trough's walls. */
  private buildTripRail(lift: Lift, group: THREE.Group, side: number): void {
    const y = side * (lift.width / 2 + POT.from + POT.reach + 0.03), way: THREE.Vector3[] = [], steps = 28, first = TIP_FROM - 0.06
    const roller = (past: number) => potPoint(lift.radius, past, 0, -POT.crank)
    for (let k = 0; k <= steps; k++) {
      const past = first + (TIP_TO - first) * k / steps, [x, z] = roller(past), [ax, az] = roller(past - 0.005), [bx, bz] = roller(past + 0.005)
      const l = Math.hypot(bx - ax, bz - az) || 1, under = ROLLER + 0.007
      // It leads in from a little lower, to take the roller without a knock.
      way.push(new THREE.Vector3(x - (bz - az) / l * under, y, z + (bx - ax) / l * under - 0.02 * Math.max(0, 1 - k / 5) ** 2))
    }
    const curve = new THREE.CatmullRomCurve3(way), rail = new THREE.TubeGeometry(curve, 48, 0.007, 10)
    const wall = lift.width * 0.45 + 0.025, top = lift.path[0][2] - lift.hub + CHANNEL_WALL - 0.02, end = way[steps]
    const at = way.reduce((best, p) => Math.abs(p.x - wall) < Math.abs(best.x - wall) ? p : best)
    const caps = [way[0], end].map(({ x, z }) => { const cap = new THREE.SphereGeometry(0.0105, 14, 10); cap.translate(x, y, z); return cap })
    this.mesh(merged([rail, ...caps, strut(new THREE.Vector3(wall, y, top), new THREE.Vector3(at.x, y, at.z), 0.014), strut(new THREE.Vector3(-wall, y, top), end, 0.014)]), this.brass, group, 'garden-noria-trip')
  }

  /**
   * An Archimedes screw in local frame: x up its axis from the lower end,
   * the whole group pitched up by the incline. The flights and shaft turn
   * about x; the water pockets ride up between the flights, level.
   */
  private buildScrew(lift: Lift): Noria {
    const L = lift.length ?? 4, incline = lift.incline ?? Math.PI / 6, R = lift.radius
    const group = new THREE.Group()
    group.name = `garden-screw-${lift.index}`
    group.position.set(lift.center[0], lift.center[1], lift.hub)
    group.rotation.set(0, -incline, Math.atan2(lift.direction[1], lift.direction[0]), 'ZYX')
    const pivot = new THREE.Group()
    group.add(pivot)
    // Open trough the screw turns in: a half-pipe of the basins' own stone.
    const radii = screwRadii(R)
    this.mesh(halfPipe(radii.outer, radii.inner, L), this.stone, group, 'garden-screw-trough')
    // Helical flights: a ribbon from the shaft to the rim, one turn per pitch.
    // Unturned, their upper end stands at the bottom of the trough: a pocket
    // has ridden all the way up just as the flight behind it gets there. The
    // steps are fine enough for occlusion to see a curve, not folds.
    const turns = L / SCREW_PITCH, steps = Math.ceil(turns * 120), upper = -Math.PI / 2 - turns * Math.PI * 2
    const positions: number[] = [], normals: number[] = [], index: number[] = []
    for (let k = 0; k <= steps; k++) {
      const x = k / steps * L, a = upper + k / steps * turns * Math.PI * 2
      for (const r of [radii.shaft, radii.flight]) {
        // The helicoid's own normal: steep by the shaft, flatter at the rim.
        const rise = SCREW_PITCH / (Math.PI * 2 * r), n = Math.hypot(1, rise)
        positions.push(x, Math.cos(a) * r, Math.sin(a) * r)
        normals.push(1 / n, Math.sin(a) * rise / n, -Math.cos(a) * rise / n)
      }
      if (k < steps) { const b = k * 2; index.push(b, b + 1, b + 2, b + 1, b + 3, b + 2) }
    }
    const flight = new THREE.BufferGeometry()
    flight.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
    flight.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
    flight.setIndex(index)
    const flightMesh = this.mesh(flight, this.flightMaterial, pivot, 'garden-screw-flights')
    flightMesh.castShadow = true
    const shaft = new THREE.CylinderGeometry(radii.shaft, radii.shaft, L + 0.3, 24)
    shaft.rotateZ(-Math.PI / 2)
    shaft.translate(L / 2, 0, 0)
    this.mesh(shaft, this.brass, pivot, 'garden-screw-shaft')
    // Bearings at both ends and a gear motor above the upper one.
    const frame: THREE.BufferGeometry[] = []
    const lower = new RoundedBoxGeometry(0.16, 0.5, 0.12, 3, 0.035); lower.translate(-0.12, 0, -R * 0.4); frame.push(lower)
    const head = new RoundedBoxGeometry(0.16, 0.6, 0.14, 3, 0.04); head.translate(L + 0.14, 0, 0); frame.push(head)
    const motor = new RoundedBoxGeometry(0.34, 0.3, 0.26, 4, 0.08); motor.translate(L + 0.3, 0, 0.22); frame.push(motor)
    this.mesh(merged(frame), this.stone, group, 'garden-screw-bearings')
    const gear = new THREE.CylinderGeometry(0.16, 0.16, 0.05, 24)
    gear.rotateZ(-Math.PI / 2); gear.translate(L + 0.2, 0, 0)
    this.mesh(gear, this.brass, pivot, 'garden-screw-gear')
    // Posts from the ground to the upper bearing (the lower end sits in the sump).
    const top = lift.hub + L * Math.sin(incline)
    const post = new THREE.CylinderGeometry(0.07, 0.09, top, 12)
    post.rotateX(Math.PI / 2)
    const run = L * Math.cos(incline)
    post.translate(lift.center[0] + lift.direction[0] * (run + 0.1), lift.center[1] + lift.direction[1] * (run + 0.1), top / 2)
    this.mesh(post, this.stone, this.group, 'garden-screw-post')
    // Pockets of level water that ride up on the flights. The wall and the
    // shaft hide their edges.
    const pocket = new ScrewPocket(radii.inner + 0.003, radii.shaft - 0.002, SCREW_PITCH, incline), surfaces = Array.from({ length: pocket.steps + 1 }, (_, step) => pocket.surface(step))
    this.geometries.push(...surfaces)
    const count = Math.max(2, Math.floor(L / SCREW_PITCH))
    const water = Array.from({ length: count }, () => {
      const mesh = new THREE.Mesh(surfaces[0], this.water)
      mesh.name = 'garden-screw-pocket-water'
      mesh.visible = false; mesh.receiveShadow = true; mesh.renderOrder = 4
      group.add(mesh)
      return mesh
    })
    this.group.add(group)
    return { group, pivot, water, screw: { count, length: L, pocket, surfaces } }
  }

  /**
   * A rain chain of copper cups hanging from a spout's lip to the pool below.
   * A board across the lip gathers the water into the notch above the chain.
   */
  private buildChain(edge: Edge): void {
    const lip = edge.lipEnd!, top = edge.crest - 0.02
    const below = this.layout.pools[edge.b]
    const bottom = below.floor + 0.12
    const parts: THREE.BufferGeometry[] = []
    const x = lip[0] + edge.normal[0] * 0.05, y = lip[1] + edge.normal[1] * 0.05
    for (let z = top - 0.08, k = 0; z > bottom; z -= 0.14, k++) {
      const cup = new THREE.CylinderGeometry(0.055, 0.03, 0.07, 14, 1, true)
      cup.rotateX(Math.PI / 2)
      cup.translate(x, y, z)
      parts.push(cup)
      const ring = new THREE.TorusGeometry(0.018, 0.005, 6, 12)
      ring.rotateY(k % 2 ? Math.PI / 2 : 0)
      ring.translate(x, y, z - 0.07)
      parts.push(ring)
    }
    const hook = new THREE.TorusGeometry(0.04, 0.008, 8, 16)
    hook.translate(x, y, top)
    parts.push(hook)
    const half = edge.width / 2 + 0.045, rim = CHANNEL_WALL - 0.045, brow = CHANNEL_WALL - 0.008, notch = CHAIN_NOTCH / 2, plate = new THREE.Shape()
    plate.moveTo(-half, -0.02); plate.lineTo(half, -0.02); plate.lineTo(half, rim)
    plate.quadraticCurveTo(half - 0.02, brow, half - 0.07, brow); plate.lineTo(notch + 0.03, brow); plate.quadraticCurveTo(notch + 0.012, brow, notch + 0.01, brow - 0.02)
    plate.lineTo(notch, 0.03); plate.quadraticCurveTo(notch, 0.003, notch - 0.03, 0.003); plate.lineTo(0.03 - notch, 0.003); plate.quadraticCurveTo(-notch, 0.003, -notch, 0.03)
    plate.lineTo(-notch - 0.01, brow - 0.02); plate.quadraticCurveTo(-notch - 0.012, brow, -notch - 0.03, brow); plate.lineTo(0.07 - half, brow); plate.quadraticCurveTo(0.02 - half, brow, -half, rim)
    const weir = new THREE.ExtrudeGeometry(plate, { depth: 0.012, bevelEnabled: true, bevelSize: 0.004, bevelOffset: -0.004, bevelThickness: 0.004, bevelSegments: 2, curveSegments: 8 })
    const [dx, dy] = edge.normal
    weir.applyMatrix4(new THREE.Matrix4().set(-dy, 0, dx, lip[0] - dx * 0.006, dx, 0, dy, lip[1] - dy * 0.006, 0, 1, 0, edge.crest, 0, 0, 0, 1))
    parts.push(weir)
    if (parts.length) this.mesh(merged(parts), this.brass, this.group, 'garden-rain-chain')
  }

  update(state: GardenState): void {
    let dt = this.previousTime === null ? 0 : state.time - this.previousTime
    if (dt < 0) dt = 0
    this.previousTime = state.time
    this.moved = false
    this.layout.tippers.forEach((tipper, i) => {
      const angle = state.tipperAngles[i] ?? TIPPER_REST
      const pivot = this.tippers[i].pivot
      if (Math.abs(pivot.rotation.y - angle) > 1e-4) this.moved = true
      pivot.rotation.y = angle
    })
    // Wheels and norias turn as the physics turns them.
    this.layout.wheels.forEach((_, i) => {
      const part = this.wheels[i], angle = state.wheelAngles[i] ?? 0
      if (Math.abs(part.pivot.rotation.y - angle) > 1e-4) this.moved = true
      part.pivot.rotation.y = angle
    })
    this.layout.lifts.forEach((lift, i) => {
      const noria = this.norias[i], angle = state.noriaAngles[i] ?? 0
      if (noria.screw) {
        // Held on its axle, a right-handed thread pushes the water ahead of it when it turns counter-clockwise, seen from below.
        const { count, length, pocket, surfaces } = noria.screw
        if (Math.abs(noria.pivot.rotation.x + angle) > 1e-4) this.moved = true
        noria.pivot.rotation.x = -angle
        noria.water.forEach((object, k) => {
          const mesh = object as THREE.Mesh, fill = state.noriaPots[i * NORIA_BUCKETS + k] ?? 0
          const room = (count - (((k + angle / (Math.PI * 2)) % count) + count) % count) * SCREW_PITCH, step = pocket.step(fill, room)
          mesh.visible = step > 0
          mesh.position.x = length - room
          mesh.geometry = surfaces[step]
        })
        return
      }
      if (Math.abs(noria.pivot.rotation.y - angle) > 1e-4) this.moved = true
      noria.pivot.rotation.y = angle
      const { parts, middle, tray, full } = noria.pots!
      noria.water.forEach((mesh, k) => {
        const past = pastTop(k, angle), tilt = potTilt(past), [x, z] = potPoint(lift.radius, past, 0, 0)
        const place = this.place.makeRotationY(-tilt).setPosition(x, middle, z)
        for (const part of parts) part.setMatrixAt(k, place)
        // Level water between the pot's walls, no higher than its lower lip.
        const fill = state.noriaPots[i * NORIA_BUCKETS + k] ?? 0
        tray.turn(-tilt)
        tray.volume = Math.min(fill * full * 0.96, tray.brimful())
        mesh.visible = tray.volume > full * 0.02
        if (!mesh.visible) return
        tray.settle()
        const [from, to] = tray.span()
        mesh.position.set(x + (from + to) / 2, middle, z + tray.level)
        mesh.scale.set(to - from + 0.006, tray.width + 0.006, 1)
      })
      for (const part of parts) part.instanceMatrix.needsUpdate = true
    })
  }

  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose()
    for (const mesh of this.instanced) mesh.dispose()
    this.potWater.dispose(); this.flightMaterial.dispose()
    this.bamboo.dispose(); this.teak.dispose();
    this.group.clear()
  }
}
