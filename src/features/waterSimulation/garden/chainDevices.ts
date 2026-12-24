import * as THREE from 'three'
import type { Gate, GardenLayout, Scoop } from './layout'
import { writeHeight } from './materials'
import { GATE_BUCKET_DEPTH, GATE_BUCKET_DROP, GATE_BUCKET_RADIUS, GATE_BUCKET_REACH, pointAlong, TILE_HEIGHT, TILE_SHARE, TILE_THICKNESS } from './mechanics'
import { PAIL, SEESAW, SEESAW_FOOT, Tray, pailShape, seesawShape } from './physics/chain'
import { GATE_STATE, SCOOP_STATE, type GardenState } from './simulation'
import { board, createWoodMaterial, grained, merged, strut } from './timber'

/**
 * Where a chain reaction is happening right now: the last domino to have
 * gone over, then the wheel a siphon has just set spinning, the seesaw and
 * its pails while they pour, and the bucket while it fills. Null when the
 * garden has no such machines or nothing moves.
 */
export function chainAction(layout: GardenLayout, state: GardenState): THREE.Vector3 | null {
  for (const run of layout.tiles) {
    const leans = state.tiles.subarray(run.first, run.first + run.at.length), last = leans.length - 1
    if (leans[0] < 0.6 || leans[last] > 0.6) continue
    let front = 0
    while (front < last && leans[front + 1] > 0.6) front++
    const { x, y, z } = pointAlong(layout.edges[run.edge].path!, run.at[front])
    return new THREE.Vector3(x, y, z)
  }
  for (const wheel of layout.wheels) {
    const { siphon } = layout.edges[wheel.edge]
    if (siphon !== undefined && state.siphonPrimed[siphon] > 0.5) return new THREE.Vector3(wheel.center[0], wheel.center[1], wheel.z)
  }
  const pouring = layout.scoops.some((scoop, i) => scoop.kind === 'pail' && state.scoops[i * SCOOP_STATE] > 0.15)
  if (pouring) {
    const middle = new THREE.Vector3()
    for (const { at, z } of layout.scoops) middle.add(new THREE.Vector3(at[0], at[1], z).divideScalar(layout.scoops.length))
    return middle
  }
  const waiting = layout.gates.find(gate => state.gates[gate.index * GATE_STATE] === 0 && state.gates[gate.index * GATE_STATE + 1] > 0.05)
  return waiting ? new THREE.Vector3(waiting.bucket[0], waiting.bucket[1], waiting.bucketTop) : null
}

/**
 * The machines of the water dominoes: a sluice blade and the bucket that
 * hauls it up, a row of glazed dominoes on brass axles, a teak seesaw and
 * two flights of copper pails. They stand and swing exactly as the physics
 * leaves them, and hold the water it says they hold.
 */

type Point = readonly [number, number]

const SHEET = 0.014

/** A bent sheet: the polyline (x, z) given a thickness outwards, drawn out along y. */
function trough(line: readonly Point[], width: number, thickness: number): THREE.BufferGeometry {
  const normal = (i: number): Point => {
    const a = line[Math.max(0, i - 1)], b = line[Math.min(line.length - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    return [(b[1] - a[1]) / l, -(b[0] - a[0]) / l]
  }
  const shape = new THREE.Shape()
  line.forEach(([x, z], i) => { if (i) shape.lineTo(x, z); else shape.moveTo(x, z) })
  for (let i = line.length - 1; i >= 0; i--) {
    const [nx, nz] = normal(i)
    shape.lineTo(line[i][0] + nx * thickness, line[i][1] + nz * thickness)
  }
  shape.closePath()
  return upright(shape, width)
}

/** A plan of the swing plane (x, z) drawn out along y, centred. */
function upright(shape: THREE.Shape, width: number, bevel = 0): THREE.BufferGeometry {
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: width - bevel * 2, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 2, curveSegments: 10 })
  geometry.translate(0, 0, -(width - bevel * 2) / 2)
  geometry.rotateX(Math.PI / 2)
  return geometry
}

/** The section with its corners rounded, so sheet metal looks bent, not folded. */
function eased(line: readonly Point[], share = 0.3, steps = 5): Point[] {
  const out: Point[] = [line[0]]
  for (let i = 1; i < line.length - 1; i++) {
    const [p, q, r] = [line[i - 1], line[i], line[i + 1]]
    const a: Point = [q[0] + (p[0] - q[0]) * share, q[1] + (p[1] - q[1]) * share], b: Point = [q[0] + (r[0] - q[0]) * share, q[1] + (r[1] - q[1]) * share]
    for (let k = 0; k <= steps; k++) {
      const t = k / steps, s = 1 - t
      out.push([a[0] * s * s + 2 * q[0] * s * t + b[0] * t * t, a[1] * s * s + 2 * q[1] * s * t + b[1] * t * t])
    }
  }
  out.push(line[line.length - 1])
  return out
}

const shapeOf = (line: readonly Point[]) => {
  const shape = new THREE.Shape()
  line.forEach(([x, z], i) => { if (i) shape.lineTo(x, z); else shape.moveTo(x, z) })
  shape.closePath()
  return shape
}

/** Points along a cubic Bézier curve, without its first. */
const curved = ([a, b, c, d]: readonly Point[], steps = 14): Point[] => Array.from({ length: steps }, (_, k) => {
  const t = (k + 1) / steps, s = 1 - t, at = (i: 0 | 1) => a[i] * s ** 3 + 3 * b[i] * s * s * t + 3 * c[i] * s * t * t + d[i] * t ** 3
  return [at(0), at(1)]
})

/**
 * The top edge of a pail's cheeks (x, z about the axle), from its tail to its
 * spout. A pour stands over the spout by the head that drives it, so the edge
 * arches up like a coal scuttle's and comes down to the spout round a nose.
 */
export function pailRim(size: number): Point[] {
  const tail = PAIL[0], spout = PAIL[PAIL.length - 1], nose: Point = [0.362, 0.272]
  return [tail, ...curved([tail, [-0.025, 0.366], [0.212, 0.346], nose]), ...curved([nose, [0.384, 0.261], [0.388, 0.238], spout], 6)].map(([x, z]) => [x * size, z * size])
}

/** The same for the right half of a seesaw, from its divider to its lip: a sweep that holds the head of water at the lip between two rounded prows. */
export function seesawRim(size: number): Point[] {
  const lip = SEESAW[3], prow: Point = [0.648, 0.456], top: Point = [0.053, SEESAW[0][1]]
  return [top, ...curved([top, [0.263, 0.585], [0.47, 0.458], prow]), ...curved([prow, [0.69, 0.455], [0.704, 0.41], [lip[0], lip[1] + 0.005]], 8)].map(([x, z]) => [x * size, z * size])
}

/** A slim round pillar with a small foot and collar, carrying an axle. */
function pillar(x: number, y: number, bottom: number, top: number, radius: number): THREE.BufferGeometry {
  const height = Math.max(0.05, top - bottom)
  const profile = [[radius * 2.1, 0], [radius * 2.1, 0.03], [radius * 1.25, 0.07], [radius, 0.14], [radius * 0.94, height - 0.1], [radius * 1.3, height - 0.07], [radius * 1.3, height - 0.035], [radius * 0.98, height - 0.02], [radius * 0.98, height + 0.03], [0.0001, height + 0.045]]
    .map(([r, z]) => new THREE.Vector2(r, Math.min(z, height + 0.045)))
  const geometry = new THREE.LatheGeometry(profile, 20)
  geometry.rotateX(Math.PI / 2)
  geometry.translate(x, y, bottom)
  return geometry
}

interface Swinging { pivot: THREE.Group; water: THREE.Mesh[]; trays: Tray[] }
interface Sluice { gate: Gate; blade: THREE.Group; bucket: THREE.Group; ropes: [THREE.Mesh, THREE.Mesh]; pulleys: THREE.Object3D[]; water: THREE.Mesh; top: number }

const PULLEY = 0.055

export class ChainDevices {
  readonly group = new THREE.Group()
  /** Set whenever a part moved, so the caller can refresh the shadows. */
  moved = false
  private readonly geometries: THREE.BufferGeometry[] = []
  private readonly materials: THREE.Material[] = []
  private readonly sluices: Sluice[] = []
  private readonly scoops: Swinging[] = []
  private readonly tiles: THREE.InstancedMesh[] = []
  private readonly pips: { mesh: THREE.InstancedMesh; tile: number[]; local: THREE.Matrix4[] } | null = null
  private readonly hinges: THREE.Matrix4[] = []
  private readonly leans: Float32Array
  private readonly teak = createWoodMaterial('#b08f69', '#6d4e36', 95, { roughness: 0.55 })
  private readonly copper = writeHeight(new THREE.MeshPhysicalMaterial({ color: 0xe2b190, metalness: 1, roughness: 0.3, envMapIntensity: 1.2, side: THREE.DoubleSide }))
  private readonly rope = writeHeight(new THREE.MeshStandardMaterial({ color: 0xd8cbb0, roughness: 0.95 }))

  constructor(private readonly layout: GardenLayout, private readonly ceramic: THREE.Material, private readonly brass: THREE.Material, private readonly water: THREE.Material) {
    this.group.name = 'garden-chain-machinery'
    this.materials.push(this.teak, this.copper, this.rope)
    for (const gate of layout.gates) this.sluices.push(this.buildSluice(gate))
    for (const scoop of layout.scoops) this.scoops.push(scoop.kind === 'pail' ? this.buildPail(scoop) : this.buildSeesaw(scoop))
    const count = layout.tiles.reduce((sum, run) => sum + run.at.length, 0)
    this.leans = new Float32Array(count).fill(NaN)
    if (count) this.pips = this.buildTiles(count)
  }

  private mesh(geometry: THREE.BufferGeometry, material: THREE.Material, parent: THREE.Object3D, name: string): THREE.Mesh {
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = name; mesh.castShadow = true; mesh.receiveShadow = true
    this.geometries.push(geometry)
    parent.add(mesh)
    return mesh
  }

  /** The level surface of the water in a tray; scaled and moved every frame. */
  private surface(parent: THREE.Object3D): THREE.Mesh {
    const mesh = this.mesh(new THREE.PlaneGeometry(1, 1), this.water, parent, 'garden-scoop-water')
    mesh.castShadow = false; mesh.renderOrder = 4
    return mesh
  }

  // -------------------------------------------------------------------------

  private buildSluice(gate: Gate): Sluice {
    const frame = new THREE.Group()
    frame.name = `garden-sluice-${gate.index}`
    frame.position.set(gate.at[0], gate.at[1], gate.crest)
    frame.rotation.z = Math.atan2(gate.direction[1], gate.direction[0])
    this.group.add(frame)
    const top = gate.blade + gate.travel + 0.34, side = gate.width / 2 + 0.085, reach = GATE_BUCKET_REACH, near = 0.035
    // Two posts against the wall, each with an arm out over the chute and a knee under it.
    const timber: THREE.BufferGeometry[] = []
    for (const s of [-1, 1]) {
      const upstand = board(0.07, 0.07, top + 0.16, s * 0.21 + 0.4)
      upstand.translate(near, s * side, (top - 0.04) / 2)
      const arm = board(reach + 0.3, 0.055, 0.065, s * 0.13 + 0.7)
      arm.translate((reach + 0.16) / 2, s * side, top)
      const knee = strut(new THREE.Vector3(near, s * side, top - 0.24), new THREE.Vector3(near + 0.22, s * side, top - 0.02), 0.04)
      timber.push(upstand, arm, grained(knee, s * 0.3, (x, y, z) => [x + z, y, x - z]))
    }
    this.mesh(merged(timber), this.teak, frame, 'garden-sluice-frame')
    const axles = [near, reach].map(x => {
      const axle = new THREE.CylinderGeometry(0.011, 0.011, side * 2 + 0.1, 12)
      axle.translate(x, 0, top)
      return axle
    })
    this.mesh(merged(axles), this.brass, frame, 'garden-sluice-axles')
    const pulleys = [near, reach].map(x => {
      const wheel = new THREE.Group()
      wheel.position.set(x, 0, top)
      const parts: THREE.BufferGeometry[] = []
      for (const y of [-0.016, 0.016]) {
        const rim = new THREE.TorusGeometry(PULLEY, 0.008, 8, 28)
        rim.rotateX(Math.PI / 2); rim.translate(0, y, 0); parts.push(rim)
      }
      const groove = new THREE.CylinderGeometry(PULLEY - 0.006, PULLEY - 0.006, 0.03, 28, 1, true)
      parts.push(groove)
      for (let k = 0; k < 3; k++) { const spoke = new THREE.BoxGeometry(PULLEY * 1.9, 0.012, 0.01); spoke.rotateY(k * Math.PI / 3); parts.push(spoke) }
      this.mesh(merged(parts), this.brass, wheel, 'garden-sluice-pulley')
      frame.add(wheel)
      return wheel
    })
    // Rope between the pulleys; the two hanging lengths are stretched each frame.
    const across = new THREE.CylinderGeometry(0.008, 0.008, reach - near, 8)
    across.rotateZ(Math.PI / 2); across.translate((reach + near) / 2, 0, top + PULLEY)
    this.mesh(across, this.rope, frame, 'garden-sluice-rope')
    const hanging = () => {
      const geometry = new THREE.CylinderGeometry(0.008, 0.008, 1, 8)
      geometry.rotateX(Math.PI / 2); geometry.translate(0, 0, -0.5)
      return this.mesh(geometry, this.rope, frame, 'garden-sluice-rope')
    }
    const ropes: [THREE.Mesh, THREE.Mesh] = [hanging(), hanging()]
    ropes[0].position.set(near - PULLEY, 0, top); ropes[1].position.set(reach + PULLEY, 0, top)

    // The blade: boards on brass straps, with a tongue that leads the spill out to the bucket.
    const blade = new THREE.Group()
    frame.add(blade)
    const planks = [0, 1, 2].map(k => {
      const plank = board(0.026, gate.width + 0.05, gate.blade / 3 - 0.004, k * 0.37 + 0.12)
      plank.translate(near - 0.005, 0, gate.blade * (k + 0.5) / 3)
      return plank
    })
    this.mesh(merged(planks), this.teak, blade, 'garden-sluice-blade')
    const straps: THREE.BufferGeometry[] = [-1, 1].map(s => {
      const strap = new THREE.BoxGeometry(0.036, 0.022, gate.blade - 0.02)
      strap.translate(near - 0.005, s * gate.width * 0.36, gate.blade / 2)
      return strap
    })
    const tongue = new THREE.Shape()
    const wide = gate.width / 2 + 0.01, slim = 0.09, out = reach - 0.07
    tongue.moveTo(near - 0.02, -wide); tongue.lineTo(near + 0.05, -wide); tongue.lineTo(out, -slim); tongue.lineTo(out, slim); tongue.lineTo(near + 0.05, wide); tongue.lineTo(near - 0.02, wide); tongue.closePath()
    const plate = new THREE.ExtrudeGeometry(tongue, { depth: 0.008, bevelEnabled: false })
    const lean = (geometry: THREE.BufferGeometry) => { geometry.translate(-near, 0, 0); geometry.rotateY(0.13); geometry.translate(near, 0, gate.blade); return geometry }
    straps.push(lean(plate))
    for (const s of [-1, 1]) straps.push(lean(strut(new THREE.Vector3(near + 0.05, s * wide, 0.012), new THREE.Vector3(out, s * slim, 0.012), 0.014)))
    // A brass bail the rope is tied to.
    const bail = new THREE.TorusGeometry(gate.width * 0.36, 0.007, 8, 24, Math.PI)
    bail.rotateX(Math.PI / 2); bail.rotateZ(Math.PI / 2); bail.scale(1, 1, 0.55); bail.translate(near - PULLEY, 0, gate.blade - 0.01)
    straps.push(bail)
    this.mesh(merged(straps), this.brass, blade, 'garden-sluice-fittings')

    // The bucket: tapered staves under two hoops, hung from a bail.
    const bucket = new THREE.Group()
    bucket.position.set(reach + PULLEY, 0, 0)
    frame.add(bucket)
    const R = GATE_BUCKET_RADIUS, D = GATE_BUCKET_DEPTH, staves: THREE.BufferGeometry[] = [], count = 14
    for (let k = 0; k < count; k++) {
      const stave = board(0.018, Math.PI * 2 * R / count * 1.02, D + 0.02, k * 0.618)
      stave.rotateY(0.07)
      stave.translate(R - 0.004, 0, -D / 2)
      stave.rotateZ(k / count * Math.PI * 2)
      staves.push(stave)
    }
    const foot = new THREE.CircleGeometry(R * 0.98, 28)
    foot.translate(0, 0, -D + 0.015)
    staves.push(grained(foot, 0.4, (x, y, z) => [x, y, z]))
    this.mesh(merged(staves), this.teak, bucket, 'garden-sluice-bucket')
    const hoops: THREE.BufferGeometry[] = [[-0.045, 0.012], [-D + 0.06, 0.004]].map(([z, grow]) => {
      const hoop = new THREE.CylinderGeometry(R + 0.004 + grow, R + 0.002 + grow, 0.022, 36, 1, true)
      hoop.rotateX(Math.PI / 2); hoop.translate(0, 0, z)
      return hoop
    })
    const handle = new THREE.TorusGeometry(R + 0.006, 0.007, 8, 28, Math.PI)
    handle.rotateX(Math.PI / 2); handle.rotateZ(Math.PI / 2); handle.scale(1, 1, 0.95); handle.translate(0, 0, -0.03)
    hoops.push(handle)
    this.mesh(merged(hoops), this.brass, bucket, 'garden-sluice-hoops')
    const water = this.mesh(new THREE.CircleGeometry(R - 0.012, 28), this.water, bucket, 'garden-scoop-water')
    water.castShadow = false; water.renderOrder = 4
    return { gate, blade, bucket, ropes, pulleys, water, top }
  }

  // -------------------------------------------------------------------------

  private stand(scoop: Scoop, name: string, side: number, radius: number): THREE.Group {
    const frame = new THREE.Group()
    frame.name = name
    frame.position.set(scoop.at[0], scoop.at[1], scoop.z)
    frame.rotation.z = Math.atan2(scoop.direction[1], scoop.direction[0])
    const base = scoop.base - scoop.z
    this.mesh(merged([-1, 1].map(s => pillar(0, s * side, base, 0.02, radius))), this.ceramic, frame, `${name}-pillars`)
    const axles = [-1, 1].map(s => {
      const axle = new THREE.CylinderGeometry(0.014, 0.014, side - scoop.width / 2 + 0.03, 12)
      axle.translate(0, s * (side + scoop.width / 2 + 0.03) / 2, 0)
      return axle
    })
    this.mesh(merged(axles), this.brass, frame, `${name}-axle`)
    this.group.add(frame)
    return frame
  }

  private buildPail(scoop: Scoop): Swinging {
    const { size, width } = scoop, shape = pailShape(size, width), section = PAIL.map(([x, z]): Point => [x * size, z * size])
    const frame = this.stand(scoop, `garden-pail-${scoop.index}`, width / 2 + 0.05, 0.02)
    const pivot = new THREE.Group()
    frame.add(pivot)
    const line = eased(section, 0.34), parts = [trough(line, width, SHEET)]
    for (const s of [-1, 1]) {
      const cheek = upright(shapeOf([...line, ...pailRim(size).slice(1, -1).reverse()]), 0.012)
      cheek.translate(0, s * (width / 2 - 0.006), 0)
      parts.push(cheek)
    }
    // Rolled edges along the spout and the tail.
    const first = section[0], last = section[section.length - 1]
    for (const [x, z] of [first, last]) {
      const bead = new THREE.CylinderGeometry(0.011, 0.011, width + 0.01, 12)
      bead.translate(x, 0, z)
      parts.push(bead)
    }
    this.mesh(merged(parts), this.copper, pivot, 'garden-pail')
    // The counterweight that rights it.
    const weight = new THREE.CapsuleGeometry(0.032 * size / 0.8, width * 0.5, 6, 16)
    weight.translate(section[1][0] - 0.035, 0, section[1][1] + 0.035)
    this.mesh(weight, this.brass, pivot, 'garden-pail-weight')
    return { pivot, water: [this.surface(frame)], trays: shape.trays.map(points => new Tray(points, width)) }
  }

  private buildSeesaw(scoop: Scoop): Swinging {
    const { size, width } = scoop, shape = seesawShape(size, width), side = width / 2 + 0.07
    const frame = this.stand(scoop, 'garden-seesaw', side, 0.034)
    const base = scoop.base - scoop.z
    // A tie between the two pillars keeps the tall frame honest.
    const tie = board(0.045, side * 2, 0.06, 0.4)
    tie.translate(0, 0, base * 0.45)
    this.mesh(tie, this.teak, frame, 'garden-seesaw-tie')
    const pivot = new THREE.Group()
    frame.add(pivot)
    const right = SEESAW.map(([x, z]): Point => [x * size, z * size]), foot = SEESAW_FOOT * size, reach = right[2][0], lip = right[3]
    const timber: THREE.BufferGeometry[] = [], planks = 9
    for (let k = 0; k < planks; k++) {
      const w = reach * 2 / planks, plank = board(w - 0.004, width, 0.026, k * 0.618)
      plank.translate(-reach + w * (k + 0.5), 0, foot - 0.013)
      timber.push(plank)
    }
    for (const s of [-1, 1]) {
      // Raised end lips, and the two cheeks that carry the trough on its axle.
      const end = strut(new THREE.Vector3(s * reach, 0, foot - 0.012), new THREE.Vector3(s * lip[0], 0, lip[1]), 0.022)
      // Exactly between the cheeks: a board drawn any wider sticks out past them.
      end.computeBoundingBox()
      end.scale(1, width / (end.boundingBox!.max.y - end.boundingBox!.min.y), 1)
      timber.push(grained(end, s * 0.31, (x, y, z) => [y, x, z]))
      const cheek = new THREE.Shape()
      cheek.moveTo(-reach, foot - 0.03)
      cheek.quadraticCurveTo(-reach * 0.35, foot - 0.06, -0.075, -0.05); cheek.quadraticCurveTo(0, -0.085, 0.075, -0.05); cheek.quadraticCurveTo(reach * 0.35, foot - 0.06, reach, foot - 0.03)
      const rim = seesawRim(size)
      for (const [x, z] of [...rim].reverse()) cheek.lineTo(x, z)
      for (const [x, z] of rim) cheek.lineTo(-x, z)
      cheek.closePath()
      const plate = upright(cheek, 0.026, 0.004)
      plate.translate(0, s * (width / 2 + 0.013), 0)
      timber.push(grained(plate, s * 0.17 + 0.5, (x, y, z) => [x, z, y]))
    }
    const divider = board(0.024, width, right[0][1] - foot + 0.01, 0.77)
    divider.translate(0, 0, (right[0][1] + foot) / 2)
    timber.push(divider)
    this.mesh(merged(timber), this.teak, pivot, 'garden-seesaw-trough')
    const trims: THREE.BufferGeometry[] = [-1, 1].map(s => {
      const bead = new THREE.CylinderGeometry(0.012, 0.012, width + 0.05, 12)
      bead.translate(s * lip[0], 0, lip[1])
      return bead
    })
    const cap = new THREE.CylinderGeometry(0.018, 0.018, width + 0.02, 14)
    cap.translate(0, 0, right[0][1] + 0.004)
    trims.push(cap)
    this.mesh(merged(trims), this.brass, pivot, 'garden-seesaw-trim')
    return { pivot, water: [this.surface(frame), this.surface(frame)], trays: shape.trays.map(points => new Tray(points, width)) }
  }

  // -------------------------------------------------------------------------

  private buildTiles(count: number): { mesh: THREE.InstancedMesh; tile: number[]; local: THREE.Matrix4[] } {
    const { layout } = this
    const width = (layout.edges[layout.tiles[0].edge].width) * TILE_SHARE, H = TILE_HEIGHT, T = TILE_THICKNESS
    for (const run of layout.tiles) for (const s of run.at) {
      const { x, y, z, heading } = pointAlong(layout.edges[run.edge].path!, s)
      this.hinges.push(new THREE.Matrix4().makeRotationZ(heading).setPosition(x, y, z + 0.012))
    }
    const instanced = (geometry: THREE.BufferGeometry, material: THREE.Material, amount: number, name: string) => {
      const mesh = new THREE.InstancedMesh(geometry, material, amount)
      mesh.name = name; mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      this.geometries.push(geometry)
      this.group.add(mesh)
      return mesh
    }
    const glaze = writeHeight(new THREE.MeshPhysicalMaterial({ color: 0xf6f1e6, roughness: 0.22, clearcoat: 0.8, clearcoatRoughness: 0.12 }))
    const ink = writeHeight(new THREE.MeshPhysicalMaterial({ color: 0x1f5c78, roughness: 0.25, clearcoat: 0.6, clearcoatRoughness: 0.15 }))
    this.materials.push(glaze, ink)
    const slab = new THREE.Shape(), r = 0.03, w = width / 2 - 0.006
    slab.moveTo(-w + r, 0.006); slab.lineTo(w - r, 0.006); slab.quadraticCurveTo(w, 0.006, w, 0.006 + r); slab.lineTo(w, H - 0.006 - r); slab.quadraticCurveTo(w, H - 0.006, w - r, H - 0.006)
    slab.lineTo(-w + r, H - 0.006); slab.quadraticCurveTo(-w, H - 0.006, -w, H - 0.006 - r); slab.lineTo(-w, 0.006 + r); slab.quadraticCurveTo(-w, 0.006, -w + r, 0.006)
    const tile = new THREE.ExtrudeGeometry(slab, { depth: T - 0.012, bevelEnabled: true, bevelSize: 0.006, bevelThickness: 0.006, bevelSegments: 3, curveSegments: 6 })
    tile.translate(0, 0, -(T - 0.012) / 2)
    tile.rotateX(Math.PI / 2); tile.rotateZ(Math.PI / 2)
    this.tiles.push(instanced(tile, glaze, count, 'garden-dominoes'))
    // Brass axle through the trough's walls, with a bob each side that rights the tile.
    const outside = layout.edges[layout.tiles[0].edge].width / 2 + 0.085, fittings: THREE.BufferGeometry[] = []
    const axle = new THREE.CylinderGeometry(0.008, 0.008, outside * 2 + 0.02, 10)
    fittings.push(axle)
    for (const s of [-1, 1]) {
      const arm = new THREE.CylinderGeometry(0.005, 0.005, 0.1, 8)
      arm.rotateX(Math.PI / 2); arm.translate(0, s * outside, -0.05)
      const bob = new THREE.SphereGeometry(0.024, 16, 12)
      bob.translate(0, s * outside, -0.11)
      fittings.push(arm, bob)
    }
    this.tiles.push(instanced(merged(fittings), this.brass, count, 'garden-domino-axles'))
    // Pips and the line between the two halves, on both faces.
    const tileOf: number[] = [], local: THREE.Matrix4[] = [], quarter = H * 0.245, spread = 0.062
    const faces: Record<number, Point[]> = {
      0: [], 1: [[0, 0]], 2: [[-1, 1], [1, -1]], 3: [[-1, 1], [0, 0], [1, -1]], 4: [[-1, -1], [-1, 1], [1, -1], [1, 1]],
      5: [[-1, -1], [-1, 1], [0, 0], [1, -1], [1, 1]], 6: [[-1, -1], [-1, 0], [-1, 1], [1, -1], [1, 0], [1, 1]],
    }
    const place = (i: number, side: number, y: number, z: number, sy: number, sz: number) => {
      tileOf.push(i)
      local.push(new THREE.Matrix4().makeScale(1, sy, sz).setPosition(side * T / 2, y, z))
    }
    for (let i = 0; i < count; i++) for (const side of [-1, 1]) {
      place(i, side, 0, H / 2, width * 0.36 / 0.0165, 0.18)
      // Neighbouring halves match, as in a laid game.
      const ends = side < 0 ? [i % 7, (i + 1) % 7] : [(i + 3) % 7, (i + 4) % 7]
      ends.forEach((value, half) => { for (const [y, z] of faces[value]) place(i, side, y * spread, H / 2 + (half ? 1 : -1) * quarter + z * spread * 0.72, 1, 1) })
    }
    const pip = new THREE.SphereGeometry(0.0165, 12, 8)
    pip.scale(0.14, 1, 1)
    const mesh = instanced(pip, ink, local.length, 'garden-domino-pips')
    mesh.castShadow = false
    return { mesh, tile: tileOf, local }
  }

  // -------------------------------------------------------------------------

  update(state: GardenState): void {
    this.moved = false
    const turn = (object: THREE.Object3D, angle: number) => {
      if (Math.abs(object.rotation.y - angle) > 1e-4) { object.rotation.y = angle; this.moved = true }
    }
    this.sluices.forEach((sluice, i) => {
      const lift = state.gates[i * GATE_STATE], load = state.gates[i * GATE_STATE + 1], { gate, blade, bucket, ropes, top } = sluice
      const rim = gate.blade - GATE_BUCKET_DROP - lift
      if (Math.abs(blade.position.z - lift) > 1e-5 || !ropes[0].scale.z) this.moved = true
      blade.position.z = lift; bucket.position.z = rim
      ropes[0].scale.z = Math.max(0.01, top - gate.blade - lift - gate.width * 0.36 * 0.55)
      ropes[1].scale.z = Math.max(0.01, top - rim - GATE_BUCKET_RADIUS * 0.95)
      for (const pulley of sluice.pulleys) turn(pulley, lift / PULLEY)
      sluice.water.visible = load > 0.02
      sluice.water.position.z = -GATE_BUCKET_DEPTH * (1 - load) + 0.012
    })
    this.scoops.forEach((scoop, i) => {
      const angle = state.scoops[i * SCOOP_STATE]
      turn(scoop.pivot, angle)
      scoop.trays.forEach((tray, k) => {
        const surface = scoop.water[k]
        tray.volume = state.scoops[i * SCOOP_STATE + 1 + k]
        surface.visible = tray.volume > 0.0008
        if (!surface.visible) return
        tray.turn(angle); tray.settle()
        const [from, to] = tray.span()
        surface.position.set((from + to) / 2, 0, tray.level)
        surface.scale.set(Math.max(0.001, to - from), tray.width - 0.03, 1)
      })
    })
    if (this.pips) this.standTiles(state.tiles)
  }

  private standTiles(leans: Float32Array): void {
    let changed = false
    for (let i = 0; i < leans.length; i++) if (!(Math.abs(leans[i] - this.leans[i]) < 2e-4)) { this.leans[i] = leans[i]; changed = true }
    if (!changed) return
    this.moved = true
    const lean = new THREE.Matrix4(), matrix = new THREE.Matrix4(), placed: THREE.Matrix4[] = []
    this.hinges.forEach((hinge, i) => {
      placed.push(new THREE.Matrix4().multiplyMatrices(hinge, lean.makeRotationY(this.leans[i])))
      for (const mesh of this.tiles) mesh.setMatrixAt(i, placed[i])
    })
    const { mesh, tile, local } = this.pips!
    local.forEach((at, k) => mesh.setMatrixAt(k, matrix.multiplyMatrices(placed[tile[k]], at)))
    for (const item of [...this.tiles, mesh]) item.instanceMatrix.needsUpdate = true
  }

  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose()
    for (const material of this.materials) material.dispose()
    for (const mesh of this.tiles) mesh.dispose()
    this.pips?.mesh.dispose()
    this.group.clear()
  }
}
