import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { type Edge, type GardenLayout, type Lift, type Tipper, type Wheel } from './layout'
import type { GardenState } from './simulation'
import { NORIA_POT, NORIA_POTS, SCREW_PITCH } from './physics/world'
import { TIPPER_ARM, TIPPER_RADIUS, TIPPER_REST, TIPPER_TAIL, paddleCount } from './mechanics'

interface Part { group: THREE.Group; pivot: THREE.Object3D }

/**
 * The water held between two flights of an inclined screw, in the screw's
 * local frame (x up the axis, centred on the pocket): the part of the round
 * trough below one level surface. Its cross-sections are circular segments
 * that shrink uphill, so the pocket is a wedge resting on the lower flight.
 */
export function screwPocketGeometry(radius: number, pitch: number, incline: number, fill: number): THREE.BufferGeometry {
  const slices = 10, arc = 14
  const sin = Math.sin(incline), cos = Math.cos(incline)
  const height = (x: number, z: number) => x * sin + z * cos
  const lowest = height(-pitch / 2, -radius), highest = height(-pitch / 2, 0)
  const level = lowest + Math.max(0, Math.min(1, fill)) * (highest - lowest)
  const positions: number[] = [], index: number[] = []
  const ring = arc + 1
  for (let k = 0; k <= slices; k++) {
    const x = -pitch / 2 + pitch * k / slices
    // The level line across this slice, as a local z; no water above the axis.
    const line = Math.max(-radius, Math.min(0, (level - x * sin) / cos))
    const half = Math.acos(Math.max(-1, Math.min(1, -line / radius)))
    for (let m = 0; m <= arc; m++) {
      const phi = -Math.PI / 2 - half + (2 * half) * m / arc
      positions.push(x, Math.cos(phi) * radius, Math.sin(phi) * radius)
    }
  }
  // Wetted trough surface, then the level top as a strip between the chord ends.
  for (let k = 0; k < slices; k++) for (let m = 0; m < arc; m++) {
    const a = k * ring + m, b = a + ring
    index.push(a, b, a + 1, a + 1, b, b + 1)
  }
  for (let k = 0; k < slices; k++) {
    const a0 = k * ring, a1 = a0 + arc, b0 = a0 + ring, b1 = b0 + arc
    index.push(a0, a1, b0, b0, a1, b1)
  }
  // The two flights close the ends.
  for (const k of [0, slices]) for (let m = 1; m < arc; m++) {
    const base = k * ring
    if (k) index.push(base, base + m, base + m + 1); else index.push(base, base + m + 1, base + m)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  return geometry
}

function merged(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const clean = list.map(geometry => {
    const result = geometry.index ? geometry.toNonIndexed() : geometry
    for (const name of Object.keys(result.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'aGrain') result.deleteAttribute(name)
    return result
  })
  const geometry = mergeGeometries(clean, false)!
  list.forEach(g => g.dispose()); clean.forEach(g => g.dispose())
  return geometry
}

/**
 * Remember where each vertex sits in its own piece of timber, before the
 * piece is put in place: (along the grain, two ways across it), and a number
 * that sets the piece apart from its neighbours.
 */
function grained(geometry: THREE.BufferGeometry, seed: number, frame: (x: number, y: number, z: number) => [number, number, number]): THREE.BufferGeometry {
  const position = geometry.getAttribute('position'), grain = new Float32Array(position.count * 4)
  for (let i = 0; i < position.count; i++) grain.set([...frame(position.getX(i), position.getY(i), position.getZ(i)), seed], i * 4)
  geometry.setAttribute('aGrain', new THREE.BufferAttribute(grain, 4))
  return geometry
}

/** A sawn board with its edges eased; the grain runs along its longest side. */
function board(sx: number, sy: number, sz: number, seed: number): THREE.BufferGeometry {
  const geometry = new RoundedBoxGeometry(sx, sy, sz, 1, Math.min(sx, sy, sz) * 0.24)
  return grained(geometry, seed, sx >= sy && sx >= sz ? (x, y, z) => [x, y, z] : sy >= sz ? (x, y, z) => [y, z, x] : (x, y, z) => [z, x, y])
}

/**
 * Timber: growth rings cut through by the board's faces, long fibres and open
 * pores along the grain, each board a shade of its own. Everything is
 * band-limited, so a distant wheel is just quietly uneven.
 */
function createWoodMaterial(light: string, dark: string, rings: number, options: THREE.MeshPhysicalMaterialParameters): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, ...options })
  const uniforms = { uWoodLight: { value: new THREE.Color(light) }, uWoodDark: { value: new THREE.Color(dark) }, uWoodRings: { value: rings } }
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aGrain;\nvarying vec4 vGrain;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGrain = aGrain;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vGrain;
        uniform vec3 uWoodLight;
        uniform vec3 uWoodDark;
        uniform float uWoodRings;
        float woodHash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
        float woodNoise(vec3 p) {
          vec3 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mix(woodHash(i), woodHash(i + vec3(1, 0, 0)), f.x), mix(woodHash(i + vec3(0, 1, 0)), woodHash(i + vec3(1, 1, 0)), f.x), f.y),
            mix(mix(woodHash(i + vec3(0, 0, 1)), woodHash(i + vec3(1, 0, 1)), f.x), mix(woodHash(i + vec3(0, 1, 1)), woodHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
        }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float woodPixel = length(fwidth(vGrain.xyz));
        float woodSeed = vGrain.w * 17.0;
        // The heart of the tree lies somewhere beside the board.
        vec2 pith = vec2(fract(vGrain.w * 7.13) - 0.5, 0.06 + 0.1 * fract(vGrain.w * 3.71));
        float wander = woodNoise(vec3(vGrain.x * 2.1, vGrain.yz * 9.0) + woodSeed) - 0.5;
        float growth = (length(vGrain.yz - pith) + wander * 0.012) * uWoodRings;
        float ring = fract(growth), latewood = smoothstep(0.25, 0.92, ring) * (1.0 - smoothstep(0.92, 1.0, ring));
        latewood = mix(latewood, 0.42, smoothstep(0.25, 0.7, woodPixel * uWoodRings));
        float fibre = woodNoise(vec3(vGrain.x * 9.0, vGrain.yz * 330.0) + woodSeed);
        fibre = mix(fibre, 0.5, smoothstep(0.3, 1.0, woodPixel * 330.0));
        float pores = smoothstep(0.7, 0.9, woodNoise(vec3(vGrain.x * 26.0, vGrain.yz * 520.0) - woodSeed)) * (1.0 - smoothstep(0.3, 0.9, woodPixel * 520.0));
        float weather = woodNoise(vec3(vGrain.x * 3.0, vGrain.yz * 22.0) + woodSeed * 1.7);
        float woodTone = clamp(0.2 + latewood * 0.42 + (fibre - 0.5) * 0.38 + (weather - 0.5) * 0.35 + (fract(vGrain.w * 5.37) - 0.5) * 0.34, 0.0, 1.0);
        diffuseColor.rgb *= mix(uWoodLight, uWoodDark, woodTone) * (1.0 - pores * 0.3);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + (fibre - 0.5) * 0.16 - latewood * 0.08 + pores * 0.15, 0.05, 1.0);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          float relief = fibre * 0.00022 - pores * 0.0003 + latewood * 0.00012;
          vec3 px = dFdx(vViewPosition), py = dFdy(vViewPosition);
          vec3 r1 = cross(py, normal), r2 = cross(normal, px);
          float determinant = dot(px, r1);
          normal = normalize(abs(determinant) * normal - sign(determinant) * (dFdx(relief) * r1 + dFdy(relief) * r2) * -1.0);
        }`)
  }
  material.customProgramCacheKey = () => 'garden-wood-v1'
  return material
}

/** A post from the bed up to an axle, in the plan frame of a device. */
function post(x: number, y: number, bottom: number, top: number, size = 0.07): THREE.BufferGeometry {
  const geometry = new RoundedBoxGeometry(size, size, Math.max(0.02, top - bottom), 2, Math.min(size, Math.max(0.02, top - bottom)) * 0.2)
  geometry.translate(x, y, (bottom + top) / 2)
  return geometry
}

/** A beam between two points (for frames and legs). */
function strut(a: THREE.Vector3, b: THREE.Vector3, size: number): THREE.BufferGeometry {
  const geometry = new RoundedBoxGeometry(size, a.distanceTo(b), size, 2, size * 0.22)
  geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize()))
  geometry.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2)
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

interface Noria extends Part { spin: number; angle: number; water: THREE.Object3D[]; screw?: { count: number; radius: number } }

/** Pot centre radius and depth along the axle (the physics' pot). */
const NORIA_POT_RADIUS = (radius: number) => radius - NORIA_POT.inset
const NORIA_POT_DEPTH = NORIA_POT.reach
/** Axle offset of the A-frames from each face of the wheel, clear of the pots. */
const NORIA_FRAME = 0.45

/** Where a noria's pots pour: over the trough, beside the top of the wheel. */
export function noriaPour(lift: Lift): { x: number; y: number; z: number } {
  if (lift.kind === 'screw') {
    const run = (lift.length ?? 4) * Math.cos(lift.incline ?? 0.5)
    return { x: lift.center[0] + lift.direction[0] * run, y: lift.center[1] + lift.direction[1] * run, z: lift.hub + (lift.length ?? 4) * Math.sin(lift.incline ?? 0.5) }
  }
  const heading = Math.atan2(lift.direction[1], lift.direction[0])
  const ax = -Math.sin(heading), ay = Math.cos(heading), start = lift.path[0]
  const side = Math.sign((start[0] - lift.center[0]) * ax + (start[1] - lift.center[1]) * ay) || 1
  const across = side * (lift.width / 2 + 0.03 + NORIA_POT_DEPTH / 2)
  return { x: lift.center[0] + ax * across, y: lift.center[1] + ay * across, z: lift.hub + NORIA_POT_RADIUS(lift.radius) - NORIA_POT.depth / 2 }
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
  private readonly bucketWater = new THREE.MeshPhysicalMaterial({ color: 0x8fd3d8, roughness: 0.05, ior: 1.333, transparent: true, opacity: 0.62 })
  private readonly geometries: THREE.BufferGeometry[] = []
  /** Screw pockets by lift and fill (in tenths), built on first use. */
  private readonly pocketShapes = new Map<string, THREE.BufferGeometry>()
  /** Flights rolled from bronze sheet. */
  private readonly flightMaterial = new THREE.MeshPhysicalMaterial({ color: 0xb29a7c, metalness: 1, roughness: 0.5, side: THREE.DoubleSide })
  private readonly potWater = new THREE.BoxGeometry(NORIA_POT.width - 0.04, NORIA_POT_DEPTH - 0.05, NORIA_POT.depth * 0.5)
  private readonly bamboo = createWoodMaterial('#cdb981', '#a08a4c', 14, { roughness: 0.42, clearcoat: 0.35, clearcoatRoughness: 0.3 })
  private readonly teak = createWoodMaterial('#a88a68', '#684c35', 95, { roughness: 0.62 })
  private previousTime: number | null = null
  /** Set whenever a part moved, so the caller can refresh the shadows. */
  moved = false

  constructor(private readonly layout: GardenLayout, private readonly ceramic: THREE.Material, private readonly brass: THREE.Material) {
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
    // Brass axle through two ceramic posts standing on the bed.
    const span = TIPPER_RADIUS + 0.09
    const axle = new THREE.CylinderGeometry(0.016, 0.016, span * 2 + 0.1, 12)
    this.mesh(axle, this.brass, group, 'garden-tipper-axle')
    const base = tipper.base - tipper.pivotZ
    this.mesh(merged([post(0, -span, base, 0.05), post(0, span, base, 0.05)]), this.ceramic, group, 'garden-tipper-posts')
    // The closed end rests (and knocks) on a small stone post.
    const [tx, , tz] = [TIPPER_TAIL * 0.8 * Math.cos(TIPPER_REST), 0, -TIPPER_TAIL * 0.8 * Math.sin(TIPPER_REST) - TIPPER_RADIUS]
    const stone = new THREE.CylinderGeometry(0.05, 0.06, Math.max(0.02, tz - base), 16)
    stone.rotateX(Math.PI / 2)
    stone.translate(tx, 0, (tz + base) / 2)
    this.mesh(stone, this.ceramic, group, 'garden-tipper-rest')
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
    this.mesh(merged([-1, 1].map(side => post(0, side * span, foot, 0.05, size))), this.ceramic, group, 'garden-wheel-posts')
    this.group.add(group)
    return { group, pivot }
  }

  /**
   * A great bucket wheel in local frame: x along its plane, y along the axle.
   * Floats between the rims take the sump's current; pots hung on the trough side
   * of the rim scoop at the bottom, rise on the +x side and pour as they
   * turn over the top, into the trough that runs beside the wheel.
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
    // Which face of the wheel the trough (and so the pots) is on.
    const start = lift.path[0]
    const side = Math.sign((start[0] - lift.center[0]) * -Math.sin(heading) + (start[1] - lift.center[1]) * Math.cos(heading)) || 1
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
    const water: THREE.Object3D[] = []
    const depth = NORIA_POT_DEPTH, inner = w / 2 + 0.03, mid = side * (inner + depth / 2)
    for (let k = 0; k < NORIA_BUCKETS; k++) {
      const a = k / NORIA_BUCKETS * Math.PI * 2
      // A pot: bottom outward, two walls and two ends, open towards the axle.
      const pw = NORIA_POT.width, pd = NORIA_POT.depth
      for (const [dx, y, dz, sx, sy, sz] of [
        [0, mid, -pd / 2, pw + 0.02, depth, 0.025], [-pw / 2, mid, 0, 0.025, depth, pd], [pw / 2, mid, 0, 0.025, depth, pd],
        [0, side * inner, 0, pw + 0.02, 0.025, pd], [0, side * (inner + depth), 0, pw + 0.02, 0.025, pd],
      ] as const) {
        const plank = board(sx, sy, sz, k * 0.618 + dx * 3 + y)
        plank.translate(dx, y, dz)
        wood.push(place(plank, a, NORIA_POT_RADIUS(R)))
      }
      // Its water stays level while the pot swings: a child that counter-rotates.
      const anchor = new THREE.Object3D()
      anchor.position.set(Math.sin(a) * NORIA_POT_RADIUS(R), mid, -Math.cos(a) * NORIA_POT_RADIUS(R))
      const fill = new THREE.Mesh(this.potWater, this.bucketWater)
      fill.name = 'garden-noria-bucket-water'
      fill.visible = false
      anchor.add(fill)
      pivot.add(anchor)
      water.push(anchor)
    }
    this.mesh(merged(wood), this.teak, pivot, 'garden-noria-wheel')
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
    this.mesh(merged(frame), this.ceramic, group, 'garden-noria-frame')
    this.group.add(group)
    return { group, pivot, spin: 0, angle: lift.index * 0.4, water }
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
    // Open trough the screw turns in: a half-pipe, glazed like the basins.
    const trough = new THREE.CylinderGeometry(R + 0.05, R + 0.05, L, 36, 1, true, Math.PI / 2, Math.PI)
    trough.rotateZ(-Math.PI / 2)
    trough.translate(L / 2, 0, 0)
    const inner = trough.clone()
    inner.scale(1, 0.94, 0.94)
    if (inner.index) inner.setIndex(Array.from(inner.index.array).reverse())
    this.mesh(merged([trough, inner]), this.ceramic, group, 'garden-screw-trough')
    // Helical flights: a ribbon from the shaft to the rim, one turn per pitch.
    const turns = L / SCREW_PITCH, steps = Math.ceil(turns * 40)
    const positions: number[] = [], normals: number[] = [], index: number[] = []
    for (let k = 0; k <= steps; k++) {
      const x = k / steps * L, a = k / steps * turns * Math.PI * 2
      for (const r of [R * 0.2, R * 0.96]) {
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
    const shaft = new THREE.CylinderGeometry(R * 0.2, R * 0.2, L + 0.3, 20)
    shaft.rotateZ(-Math.PI / 2)
    shaft.translate(L / 2, 0, 0)
    this.mesh(shaft, this.brass, pivot, 'garden-screw-shaft')
    // Bearings at both ends and a gear motor above the upper one.
    const frame: THREE.BufferGeometry[] = []
    const lower = new RoundedBoxGeometry(0.16, 0.5, 0.12, 3, 0.035); lower.translate(-0.12, 0, -R * 0.4); frame.push(lower)
    const upper = new RoundedBoxGeometry(0.16, 0.6, 0.14, 3, 0.04); upper.translate(L + 0.14, 0, 0); frame.push(upper)
    const motor = new RoundedBoxGeometry(0.34, 0.3, 0.26, 4, 0.08); motor.translate(L + 0.3, 0, 0.22); frame.push(motor)
    this.mesh(merged(frame), this.ceramic, group, 'garden-screw-bearings')
    const gear = new THREE.CylinderGeometry(0.16, 0.16, 0.05, 24)
    gear.rotateZ(-Math.PI / 2); gear.translate(L + 0.2, 0, 0)
    this.mesh(gear, this.brass, pivot, 'garden-screw-gear')
    // Posts from the ground to the upper bearing (the lower end sits in the sump).
    const top = lift.hub + L * Math.sin(incline)
    const post = new THREE.CylinderGeometry(0.07, 0.09, top, 12)
    post.rotateX(Math.PI / 2)
    const run = L * Math.cos(incline)
    post.translate(lift.center[0] + lift.direction[0] * (run + 0.1), lift.center[1] + lift.direction[1] * (run + 0.1), top / 2)
    this.mesh(post, this.ceramic, this.group, 'garden-screw-post')
    // Water pockets: wedges of level water that ride up between the flights.
    const water: THREE.Object3D[] = []
    const count = Math.max(2, Math.floor(L / SCREW_PITCH))
    for (let k = 0; k < count; k++) {
      const anchor = new THREE.Object3D()
      const fill = new THREE.Mesh(this.pocketShape(lift, 0.5), this.bucketWater)
      fill.name = 'garden-screw-pocket-water'
      fill.visible = false
      anchor.add(fill)
      group.add(anchor)
      water.push(anchor)
    }
    this.group.add(group)
    return { group, pivot, spin: 0, angle: 0, water, screw: { count, radius: R } }
  }

  private pocketShape(lift: Lift, fill: number): THREE.BufferGeometry {
    const tenths = Math.max(1, Math.min(10, Math.round(fill * 10)))
    const key = `${lift.index}:${tenths}`
    let shape = this.pocketShapes.get(key)
    if (!shape) {
      shape = screwPocketGeometry(lift.radius * 0.92, SCREW_PITCH * 0.96, lift.incline ?? Math.PI / 6, tenths / 10)
      this.pocketShapes.set(key, shape)
    }
    return shape
  }

  /** A rain chain of copper cups hanging from a spout's lip to the pool below. */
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
        const { count } = noria.screw
        if (Math.abs(noria.pivot.rotation.x - angle) > 1e-4) this.moved = true
        noria.pivot.rotation.x = angle
        noria.water.forEach((anchor, k) => {
          const fill = state.noriaPots[i * NORIA_BUCKETS + k] ?? 0
          const s = (((k + angle / (Math.PI * 2)) % count) + count) % count * SCREW_PITCH + SCREW_PITCH * 0.5
          anchor.position.set(s, 0, 0)
          const mesh = anchor.children[0] as THREE.Mesh
          mesh.visible = fill > 0.02
          if (mesh.visible) mesh.geometry = this.pocketShape(lift, fill)
        })
        return
      }
      if (Math.abs(noria.pivot.rotation.y - angle) > 1e-4) this.moved = true
      noria.pivot.rotation.y = angle
      noria.water.forEach((anchor, k) => {
        const fill = state.noriaPots[i * NORIA_BUCKETS + k] ?? 0
        const mesh = anchor.children[0] as THREE.Mesh
        mesh.visible = fill > 0.02
        // Level water in the swinging pot, settling as it empties.
        anchor.rotation.y = -angle
        mesh.scale.set(1, 1, fill)
        mesh.position.z = -NORIA_POT.depth * 0.25 * (1 - fill)
      })
    })
  }

  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose()
    this.potWater.dispose(); for (const shape of this.pocketShapes.values()) shape.dispose(); this.flightMaterial.dispose()
    this.bamboo.dispose(); this.teak.dispose(); this.bucketWater.dispose()
    this.group.clear()
  }
}
