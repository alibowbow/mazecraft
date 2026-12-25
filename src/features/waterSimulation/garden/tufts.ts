import * as THREE from 'three'
import { writeHeight } from './materials'

/**
 * Low planting: arching grass, closed fern crowns, clipped shrubs and flower
 * cushions. Every clump is one closed, rounded silhouette made of broad smooth
 * leaves, so it still reads as a soft mass when a leaf is a pixel wide.
 *
 * Geometry is z-up with the crown at the origin, about one metre across at
 * scale 1, coloured per vertex (dark and shaded inside, light at the tips).
 */
export type TuftKind = 'grass' | 'fern' | 'shrub' | 'flowers'

/** Distinct shapes per kind; instances turn and scale them. */
export const TUFT_VARIANTS = 3

/** A small seeded generator, so a garden is planted the same way every time. */
function random(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class LeafBuilder {
  readonly positions: number[] = []
  readonly normals: number[] = []
  readonly colors: number[] = []
  readonly indices: number[] = []
  private readonly across = new THREE.Vector3()
  private readonly face = new THREE.Vector3()
  private readonly shade = new THREE.Color()

  /**
   * One leaf along `spine`, `width(t)` wide, lying across `side`. Its normals lean
   * towards `soft`, the direction the whole clump faces there: the clump is lit as
   * one rounded body and single leaves do not flicker from light to dark.
   */
  leaf(spine: readonly THREE.Vector3[], side: THREE.Vector3, width: (t: number) => number, root: THREE.Color, tip: THREE.Color, soft: THREE.Vector3, blend = 0.7, fold = 0.18) {
    const first = this.positions.length / 3, last = spine.length - 1
    spine.forEach((point, i) => {
      const t = i / last, w = width(t)
      const ahead = spine[Math.min(last, i + 1)], behind = spine[Math.max(0, i - 1)]
      this.face.crossVectors(side, this.across.subVectors(ahead, behind)).normalize()
      if (this.face.z < 0) this.face.negate()
      const nx = this.face.x + (soft.x - this.face.x) * blend, ny = this.face.y + (soft.y - this.face.y) * blend, nz = this.face.z + (soft.z - this.face.z) * blend
      const l = Math.hypot(nx, ny, nz) || 1
      this.shade.lerpColors(root, tip, t)
      for (const s of [-1, 0, 1]) {
        // The edges rise a little, which gives each leaf a midrib.
        const lift = s ? w * fold : 0
        this.positions.push(point.x + side.x * w * s + this.face.x * lift, point.y + side.y * w * s + this.face.y * lift, point.z + side.z * w * s + this.face.z * lift)
        this.normals.push(nx / l, ny / l, nz / l)
        this.colors.push(this.shade.r, this.shade.g, this.shade.b)
      }
    })
    for (let i = 0; i < last; i++) for (let s = 0; s < 2; s++) {
      const a = first + i * 3 + s, b = a + 3
      this.indices.push(a, a + 1, b, a + 1, b + 1, b)
    }
  }

  /** A smooth lump: the dark heart of a shrub or the eye of a blossom. */
  lump(center: THREE.Vector3, radius: THREE.Vector3, color: THREE.Color, detail = 2) {
    const ball = new THREE.IcosahedronGeometry(1, detail), position = ball.getAttribute('position'), first = this.positions.length / 3
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), y = position.getY(i), z = position.getZ(i)
      this.positions.push(center.x + x * radius.x, center.y + y * radius.y, Math.max(0, center.z + z * radius.z))
      this.normals.push(x, y, z)
      this.colors.push(color.r, color.g, color.b)
      this.indices.push(first + i)
    }
    ball.dispose()
  }

  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3))
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3))
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3))
    geometry.setIndex(this.indices)
    geometry.computeBoundingSphere()
    return geometry
  }
}

const GOLDEN = Math.PI * (3 - Math.sqrt(5))
const tint = (hex: string, lightness: number, hue = 0) => new THREE.Color(hex).offsetHSL(hue, 0, lightness)

/** Fountain grass: one crown, broad ribbons that rise and then bow over. */
function grass(seed: number): THREE.BufferGeometry {
  const next = random(seed), leaves = new LeafBuilder(), count = 150
  for (let i = 0; i < count; i++) {
    // From upright blades in the heart to bowed ones round the skirt.
    const out = Math.sqrt((i + 0.5) / count), azimuth = i * GOLDEN + next() * 0.5
    const dir = new THREE.Vector3(Math.cos(azimuth), Math.sin(azimuth), 0)
    // Every blade rises steeply, crests and hangs: a fountain, not a star.
    const reach = (0.2 + 0.32 * out) * (0.8 + next() * 0.35), tall = (0.56 - 0.2 * out) * (0.8 + next() * 0.35), crest = 0.62 - 0.14 * out + next() * 0.08
    const spine = Array.from({ length: 9 }, (_, k) => {
      const t = k / 8, h = t < crest ? 1 - (1 - t / crest) ** 2 : 1 - 0.95 * ((t - crest) / (1 - crest)) ** 2 * (0.2 + 0.5 * out)
      return new THREE.Vector3(0, 0, Math.max(0.01, tall * h)).addScaledVector(dir, 0.07 * out + reach * Math.pow(t, 1.5))
    })
    const turn = (next() - 0.5) * 0.9
    const side = new THREE.Vector3(-Math.sin(azimuth + turn), Math.cos(azimuth + turn), 0)
    const wide = 0.0095 + next() * 0.005, tone = (next() - 0.5) * 0.06
    leaves.leaf(spine, side, t => wide * Math.min(1, 0.55 + t * 2) * Math.pow(1 - t, 0.55) + 0.0012, tint('#5d8a48', tone), tint('#c6d690', tone, (next() - 0.5) * 0.02),
      new THREE.Vector3(dir.x * out * 0.8, dir.y * out * 0.8, 0.75).normalize())
  }
  return leaves.build()
}

/** Shield fern: arching fronds whose leaflets overlap into one solid feather. */
function fern(seed: number): THREE.BufferGeometry {
  const next = random(seed), leaves = new LeafBuilder(), fronds = 18, nodes = 15
  for (let f = 0; f < fronds; f++) {
    const inner = f % 3 === 2, azimuth = f * GOLDEN + next() * 0.3, dir = new THREE.Vector3(Math.cos(azimuth), Math.sin(azimuth), 0)
    const side = new THREE.Vector3(-dir.y, dir.x, 0)
    const reach = (inner ? 0.34 : 0.6) * (0.85 + next() * 0.28), tall = (inner ? 0.58 : 0.4) * (0.88 + next() * 0.24), tone = (next() - 0.5) * 0.04
    const at = (t: number) => new THREE.Vector3(0, 0, 0.02 + tall * (1.9 * t - 1.45 * t * t)).addScaledVector(dir, reach * Math.pow(t, 1.15))
    const soft = new THREE.Vector3(dir.x * 0.5, dir.y * 0.5, 0.85).normalize()
    const root = tint('#47783f', tone), tip = tint('#93bd6c', tone)
    leaves.leaf(Array.from({ length: 9 }, (_, k) => at(k / 8)), side, t => 0.009 * (1 - t) + 0.002, root, tip, soft)
    for (let n = 1; n <= nodes; n++) {
      const t = n / (nodes + 0.6), base = at(t), tangent = at(Math.min(1, t + 0.04)).sub(at(t - 0.04)).normalize()
      // Longest a third of the way out; each leaflet is broader than the gap to the next.
      const long = 0.125 * Math.pow(Math.sin(Math.PI * Math.min(1, 0.16 + t * 0.86)), 0.8), wide = Math.max(0.016, reach / nodes * 0.66)
      const shade = root.clone().lerp(tip, 0.25 + t * 0.6)
      for (const s of [-1, 1]) {
        const heading = side.clone().multiplyScalar(s).addScaledVector(tangent, 0.42 + t * 0.5).normalize()
        const spine = Array.from({ length: 4 }, (_, k) => base.clone().addScaledVector(heading, long * k / 3).add(new THREE.Vector3(0, 0, -long * 0.22 * (k / 3) ** 2)))
        leaves.leaf(spine, tangent, u => wide * Math.sqrt(Math.max(0, 1 - u ** 2.4)) + 0.001, shade, tip, soft, 0.75, 0.1)
      }
    }
  }
  return leaves.build()
}

/** A clipped shrub: a dark heart under a close coat of short leaves. */
function shrub(seed: number): THREE.BufferGeometry {
  const next = random(seed), leaves = new LeafBuilder(), count = 300
  const [a, b, c] = [next() * 6.28, next() * 6.28, next() * 6.28]
  const swell = (azimuth: number, rise: number) => 1 + 0.07 * Math.sin(azimuth * 2 + a) + 0.05 * Math.sin(azimuth * 3 + b) + 0.05 * Math.sin(rise * 5 + c)
  leaves.lump(new THREE.Vector3(0, 0, 0.17), new THREE.Vector3(0.36, 0.36, 0.27), tint('#356240', 0), 3)
  for (let i = 0; i < count; i++) {
    const rise = 1 - (i + 0.5) / count * 1.12, azimuth = i * GOLDEN, ring = Math.sqrt(Math.max(0, 1 - rise * rise)), r = swell(azimuth, rise)
    const outward = new THREE.Vector3(Math.cos(azimuth) * ring, Math.sin(azimuth) * ring, rise)
    const foot = new THREE.Vector3(outward.x * 0.37 * r, outward.y * 0.37 * r, Math.max(0.01, 0.17 + outward.z * 0.28 * r))
    const heading = outward.clone().add(new THREE.Vector3((next() - 0.5) * 1.1, (next() - 0.5) * 1.1, 0.35 + next() * 0.4)).normalize()
    const side = new THREE.Vector3().crossVectors(heading, new THREE.Vector3(next() - 0.5, next() - 0.5, next() + 0.2)).normalize()
    const long = 0.075 + next() * 0.04, tone = (next() - 0.5) * 0.06
    leaves.leaf([0, 0.5, 1].map(t => foot.clone().addScaledVector(heading, long * t - 0.015)), side, t => 0.02 * Math.sin(Math.PI * (0.2 + t * 0.78)) + 0.001,
      tint('#437a4a', tone), tint('#95c07f', tone), outward, 0.8, 0.1)
  }
  return leaves.build()
}

/** A low cushion of leaves carrying small round blossoms. */
function flowers(seed: number): THREE.BufferGeometry {
  const next = random(seed), leaves = new LeafBuilder(), count = 56
  for (let i = 0; i < count; i++) {
    const out = Math.sqrt((i + 0.5) / count), azimuth = i * GOLDEN, dir = new THREE.Vector3(Math.cos(azimuth), Math.sin(azimuth), 0)
    const top = 0.17 * (1 - out * out * 0.7), side = new THREE.Vector3(-dir.y, dir.x, 0), long = 0.11 + next() * 0.05, tone = (next() - 0.5) * 0.05
    const foot = dir.clone().multiplyScalar(out * 0.34).setZ(top * 0.35)
    const spine = [0, 0.5, 1].map(t => foot.clone().addScaledVector(dir, long * t * 0.8).add(new THREE.Vector3(0, 0, top * (1.2 * t - 0.75 * t * t))))
    leaves.leaf(spine, side, t => 0.038 * Math.sin(Math.PI * (0.18 + t * 0.8)) + 0.001, tint('#48803f', tone), tint('#93c06c', tone), new THREE.Vector3(dir.x * out * 0.7, dir.y * out * 0.7, 0.8).normalize())
  }
  // One colour to a clump, with a little white in it.
  const main = ['#fffaf2', '#f7b6c9', '#b9a6ec'][Math.floor(seed / 17) % 3], petals = [main, main, main, '#fffaf2'], blooms = 26
  for (let i = 0; i < blooms; i++) {
    const out = Math.sqrt((i + 0.4) / blooms), azimuth = i * GOLDEN + 1.1, size = 0.04 + next() * 0.018
    const center = new THREE.Vector3(Math.cos(azimuth) * out * 0.36, Math.sin(azimuth) * out * 0.36, 0.2 - 0.09 * out * out + next() * 0.035)
    const facing = new THREE.Vector3(center.x * 0.9, center.y * 0.9, 1).normalize(), color = new THREE.Color(petals[Math.floor(next() * petals.length)])
    const u = new THREE.Vector3(1, 0, 0).cross(facing).normalize(), v = facing.clone().cross(u), start = next() * 6.28
    for (let p = 0; p < 5; p++) {
      const angle = start + p * Math.PI * 0.4, along = u.clone().multiplyScalar(Math.cos(angle)).addScaledVector(v, Math.sin(angle)), wide = facing.clone().cross(along)
      leaves.leaf([0, 0.5, 1].map(t => center.clone().addScaledVector(along, size * t).addScaledVector(facing, size * 0.25 * t * t)), wide,
        t => size * (0.2 + 0.42 * Math.sin(Math.PI * Math.min(1, t * 0.86))), color.clone().offsetHSL(0, 0, -0.05), color, facing, 0.9, 0.05)
    }
    leaves.lump(center.clone().addScaledVector(facing, size * 0.12), new THREE.Vector3(size, size, size).multiplyScalar(0.24), new THREE.Color('#e2b54e'), 0)
  }
  return leaves.build()
}

const BUILDERS: Record<TuftKind, (seed: number) => THREE.BufferGeometry> = { grass, fern, shrub, flowers }

export function tuftGeometry(kind: TuftKind, variant: number): THREE.BufferGeometry {
  return BUILDERS[kind](1 + (variant % TUFT_VARIANTS) * 17)
}

export interface TuftPlacement { variant: number; matrix: THREE.Matrix4; color: THREE.Color }

/** Clump size (m) at scale 1: low enough to stay beside lanterns and stones, not above them. */
const SIZE: Record<TuftKind, number> = { grass: 0.66, fern: 0.62, shrub: 0.85, flowers: 0.72 }

/** How a planting of each kind is grouped: [distance, angle, size] of every clump. */
const GROUPS: Record<TuftKind, readonly (readonly [number, number, number])[]> = {
  grass: [[0, 0, 1], [0.44, 0.4, 0.68], [0.4, 2.5, 0.52]],
  fern: [[0, 0, 1], [0.5, 1.1, 0.6]],
  shrub: [[0, 0, 1], [0.52, 0.5, 0.7], [0.46, 2.3, 0.5]],
  flowers: [[0, 0, 1], [0.48, 0.9, 0.8], [0.46, 2.6, 0.66], [0.62, 4.2, 0.5]],
}

/** A small natural group instead of a lone star: one leader with lesser companions. */
export function tuftGroup(kind: TuftKind, x: number, y: number, ground: (x: number, y: number) => number, size: number, seed: number): TuftPlacement[] {
  const scale = size * SIZE[kind]
  const next = random(seed + 101), turn = next() * Math.PI * 2
  return GROUPS[kind].map(([distance, angle, part]) => {
    const heading = turn + angle + (next() - 0.5) * 0.5, s = scale * part * (0.92 + next() * 0.16)
    const px = x + Math.cos(heading) * distance * scale, py = y + Math.sin(heading) * distance * scale
    const lean = new THREE.Quaternion().setFromEuler(new THREE.Euler((next() - 0.5) * 0.14, (next() - 0.5) * 0.14, next() * Math.PI * 2))
    return {
      variant: Math.floor(next() * TUFT_VARIANTS),
      matrix: new THREE.Matrix4().compose(new THREE.Vector3(px, py, ground(px, py) - 0.01), lean,
        new THREE.Vector3(s, s, s * (0.92 + next() * 0.2))),
      color: new THREE.Color().setHSL(0.2 + next() * 0.05, 0.1, 0.9 + next() * 0.08),
    }
  })
}

/**
 * Greenery is solid, but listed with the transparent things: it is then drawn
 * once, after the water, and not again into the picture of the beds that the
 * water bends, where nobody would miss it and every blade costs as much.
 */
export const AFTER_WATER = { transparent: true, forceSinglePass: true, blending: THREE.NoBlending } as const

/** Leaves lit as one soft body, on both faces, with sunlight glowing through. */
export function createTuftMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.72, metalness: 0, side: THREE.DoubleSide, envMapIntensity: 0.75, ...AFTER_WATER })
  material.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader
      // The normals describe the clump, not the blade: do not flip them for back faces.
      .replace('#include <normal_fragment_begin>', 'vec3 normal = normalize(vNormal);\nvec3 nonPerturbedNormal = normal;')
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
          float glow = pow(max(0.0, dot(normalize(vViewPosition), -directionalLights[0].direction)), 2.0) * 0.35 + 0.1;
          reflectedLight.directDiffuse += diffuseColor.rgb * directionalLights[0].color * glow * 0.32;
        #endif`)
  }
  material.customProgramCacheKey = () => 'garden-tufts-v1'
  return writeHeight(material)
}
