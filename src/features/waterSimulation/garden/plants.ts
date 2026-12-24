import * as THREE from 'three'
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'
import type { PlantKind } from './designs'
import type { GardenLayout } from './layout'
import type { SurfacePlan } from './physics/surface'
import { writeHeight } from './materials'
import { regionContains, type Vec2 } from './polygon'
import type { GardenSnapshot } from './simulation'
import { createTuftMaterial, tuftGeometry, tuftGroup, type TuftKind, type TuftPlacement } from './tufts'

type V3 = THREE.Vector3
const vec = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z)
const Z = vec(0, 0, 1)

/** How tall each kind stands at scale 1 (m). */
export const PLANT_HEIGHT: Record<PlantKind, number> = {
  olive: 1.45, rosemary: 0.45, fern: 0.4, stones: 0.35, pine: 1.75, maple: 1.75, cypress: 2.4, grass: 0.95, flowers: 0.25, lotus: 0.2, lantern: 1,
}

/** Repeatable random numbers in [0, 1) for one plant. */
function dice(seed: number): (a?: number, b?: number) => number {
  let state = Math.imul(Math.floor(seed * 1013) + 1, 0x9e3779b1) >>> 0
  return (a = 0, b = 1) => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return a + (b - a) * (((t ^ (t >>> 14)) >>> 0) / 4294967296)
  }
}

/** Vertices, optional shades (vertex colour) and triangles, as a geometry. */
function meshed(positions: number[], index: number[], shades?: number[]): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(shades ?? new Float32Array(positions.length).fill(1), 3))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  return geometry
}

/** A narrow, slightly folded leaf along +Z facing +Y, darker at its stalk. */
function leafGeometry(width: number, rows = 3, curl = 0.12): THREE.BufferGeometry {
  const positions: number[] = [], shades: number[] = [], index: number[] = []
  for (let row = 0; row <= rows; row++) {
    const t = row / rows, w = width * (row === rows ? 0 : Math.sin(Math.PI * (0.12 + 0.86 * t)) ** 0.8), shade = 0.8 + 0.25 * t
    for (const side of [-1, 0, 1]) {
      positions.push(side * w, (side ? w * 0.35 : 0) - t * t * curl, t)
      shades.push(shade, shade, shade)
    }
  }
  for (let row = 0; row < rows; row++) for (let side = 0; side < 2; side++) {
    const a = row * 3 + side, b = a + 3
    index.push(a, b, a + 1, a + 1, b, b + 1)
  }
  return meshed(positions, index, shades)
}

/** A blade of grass, unit length: rises along +Z and arches over towards +Y. */
function bladeGeometry(rows = 6): THREE.BufferGeometry {
  const positions: number[] = [], shades: number[] = [], index: number[] = []
  for (let row = 0; row <= rows; row++) {
    const t = row / rows, w = 0.5 * (1 - t ** 2.4) * (0.7 + 0.6 * Math.sin(Math.PI * t * 0.8)), shade = 0.55 + 0.6 * t
    for (const side of [-1, 1]) { positions.push(side * w, 0.62 * t ** 2.2, t * (1 - 0.3 * t ** 2.4)); shades.push(shade, shade, shade) }
  }
  for (let row = 0; row < rows; row++) { const a = row * 2; index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2) }
  return meshed(positions, index, shades)
}

/** A brush of short needles fanning out about +Z. */
function needleGeometry(count: number, spread: number, width: number): THREE.BufferGeometry {
  const positions: number[] = [], shades: number[] = [], index: number[] = []
  for (let k = 0; k < count; k++) {
    const a = k * 2.399963, lean = spread * Math.sqrt((k + 0.4) / count), tall = 1 - 0.25 * ((k * 5) % 7) / 7
    const cx = Math.cos(a), cy = Math.sin(a), n = positions.length / 3
    positions.push(-cy * width, cx * width, 0, cy * width, -cx * width, 0, cx * Math.sin(lean) * tall, cy * Math.sin(lean) * tall, Math.cos(lean) * tall)
    shades.push(0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 1.2, 1.2, 1.2)
    index.push(n, n + 1, n + 2)
  }
  return meshed(positions, index, shades)
}

/** A maple leaf: five pointed lobes with drooping tips, along +Z facing +Y. */
function mapleGeometry(): THREE.BufferGeometry {
  const positions = [0, 0.03, 0.3], shades = [0.92, 0.92, 0.92], index: number[] = []
  const rim: [number, number][] = [[-2.75, 0.3]]
  ;[[-1.75, 0.62], [-0.85, 0.92], [0, 1.05], [0.85, 0.92], [1.75, 0.62]].forEach(([a, r], i) => { rim.push([a, r]); if (i < 4) rim.push([a + 0.44, 0.36]) })
  rim.push([2.75, 0.3])
  for (const [a, r] of rim) { positions.push(Math.sin(a) * r * 0.62, -r * r * 0.14, 0.3 + Math.cos(a) * r * 0.62); shades.push(1.08, 1.08, 1.08) }
  for (let i = 1; i < rim.length; i++) index.push(0, i, i + 1)
  index.push(0, rim.length, 1)
  return meshed(positions, index, shades)
}

const lump = (x: number, y: number, z: number) => Math.sin(x * 3.7 + y * 2.9 + 0.7) * Math.cos(y * 3.3 - z * 4.1) * 0.6 + Math.sin(x * 7.9 - z * 6.3 + 2.1) * Math.cos(y * 8.7 + x * 2.2) * 0.4

/** A billowy cushion of foliage: unit half-widths, flat underneath. */
function cushionGeometry(): THREE.BufferGeometry {
  const geometry = bareSphere(3), position = geometry.getAttribute('position'), shades: number[] = []
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i), z = position.getZ(i), r = 1 + lump(x, y, z) * 0.13
    position.setXYZ(i, x * r, y * r, z > 0 ? z * r : z * 0.35 * r)
    const shade = 0.55 + 0.45 * Math.max(0, z) + lump(x * 2, y * 2, z * 2) * 0.12
    shades.push(shade, shade, shade)
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(shades, 3))
  geometry.computeVertexNormals()
  return geometry
}

/** Unit sphere of even triangles with shared vertices. */
function bareSphere(detail: number): THREE.BufferGeometry {
  const raw = new THREE.IcosahedronGeometry(1, detail)
  raw.deleteAttribute('uv'); raw.deleteAttribute('normal')
  const geometry = mergeVertices(raw, 1e-4)
  raw.dispose()
  return geometry
}

/**
 * A weathered boulder of unit half-width: a sphere cut down by a dozen
 * planes, with the arrises worn round.
 */
export function boulderGeometry(detail = 4): THREE.BufferGeometry {
  const roll = dice(4.7), faces = Array.from({ length: 13 }, (_, i) => {
    const z = 1 - 2 * (i + 0.5) / 13, a = i * 2.399963 + roll(-0.4, 0.4), r = Math.sqrt(1 - z * z)
    return { n: vec(Math.cos(a) * r, Math.sin(a) * r, z + roll(-0.15, 0.15)).normalize(), h: roll(0.74, 1.02) }
  })
  const geometry = bareSphere(detail), position = geometry.getAttribute('position'), d = new THREE.Vector3()
  for (let i = 0; i < position.count; i++) {
    d.fromBufferAttribute(position, i)
    let sum = 0
    for (const { n, h } of faces) { const c = d.dot(n) / h; if (c > 0) sum += c ** 16 }
    const r = Math.min(1.12, sum ** (-1 / 16)) * (1 + lump(d.x * 1.3, d.y * 1.3, d.z * 1.3) * 0.02)
    position.setXYZ(i, d.x * r, d.y * r, d.z * r)
  }
  geometry.computeVertexNormals()
  return geometry
}

/** Grey-warm stone with grain, lichen, and moss where rain collects. */
export function createStoneMaterial(moss = 0.5): THREE.MeshStandardMaterial {
  // Shadows are cast by the lit side: the far side meets the ground, where a
  // shadow bias would leave a bright seam.
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.86, envMapIntensity: 0.6, shadowSide: THREE.FrontSide })
  material.onBeforeCompile = shader => {
    shader.uniforms.uStoneMoss = { value: moss }
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vStone;\nvarying vec3 vStoneNormal;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vec4 stonePlace = vec4(transformed, 1.0);
        vec3 stoneNormal = objectNormal;
        #ifdef USE_INSTANCING
          stonePlace = instanceMatrix * stonePlace;
          mat3 stoneFrame = mat3(instanceMatrix);
          stoneNormal = stoneFrame * (stoneNormal / vec3(dot(stoneFrame[0], stoneFrame[0]), dot(stoneFrame[1], stoneFrame[1]), dot(stoneFrame[2], stoneFrame[2])));
        #endif
        vStone = (modelMatrix * stonePlace).xyz;
        vStoneNormal = mat3(modelMatrix) * stoneNormal;`)
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
      varying vec3 vStone;
      varying vec3 vStoneNormal;
      uniform float uStoneMoss;
      float stoneHash(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
      float stoneNoise(vec3 p) {
        vec3 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
        return mix(mix(mix(stoneHash(i), stoneHash(i + vec3(1, 0, 0)), u.x), mix(stoneHash(i + vec3(0, 1, 0)), stoneHash(i + vec3(1, 1, 0)), u.x), u.y),
          mix(mix(stoneHash(i + vec3(0, 0, 1)), stoneHash(i + vec3(1, 0, 1)), u.x), mix(stoneHash(i + vec3(0, 1, 1)), stoneHash(i + vec3(1, 1, 1)), u.x), u.y), u.z);
      }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float stonePixel = max(length(dFdx(vStone)), length(dFdy(vStone)));
        float stoneFine = 1.0 - smoothstep(0.003, 0.014, stonePixel);
        float stoneCloud = stoneNoise(vStone * 5.0), stoneGrain = stoneNoise(vStone * 55.0), stoneBed = stoneNoise(vec3(vStone.xy * 2.0, vStone.z * 17.0 + stoneCloud * 2.0));
        diffuseColor.rgb *= 0.9 + 0.1 * stoneCloud + (stoneBed - 0.5) * 0.12 + (stoneGrain - 0.5) * 0.24 * stoneFine;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.60, 0.58, 0.47), smoothstep(0.66, 0.78, stoneNoise(vStone * 13.0 + 5.0)) * 0.35);
        float stoneTop = normalize(vStoneNormal).z + (stoneNoise(vStone * 9.0 + 11.0) - 0.5) * 0.9 + (stoneCloud - 0.5) * 0.6;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.19, 0.235, 0.11) * (0.75 + 0.5 * stoneGrain), smoothstep(0.92, 1.2, stoneTop) * uStoneMoss);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal = normalize(normal + (vec3(stoneNoise(vStone * 31.0), stoneNoise(vStone * 31.0 + 7.0), stoneNoise(vStone * 31.0 + 19.0)) - 0.5) * 0.45 * stoneFine);`)
  }
  material.customProgramCacheKey = () => 'garden-stone-v2'
  return writeHeight(material)
}

/** A floating lotus leaf of unit radius: a notched dish with a lifted rim. */
function lotusPadGeometry(): THREE.BufferGeometry {
  const around = 30, notch = 0.16, positions = [0, 0, 0.02], shades = [1.25, 1.25, 1.05], index: number[] = []
  const rows: [number, number][] = [[0.45, 0.004], [0.86, 0.012], [1, 0.05]]
  for (const [r, z] of rows) for (let i = 0; i <= around; i++) {
    const a = notch + (Math.PI * 2 - 2 * notch) * i / around, wave = 1 + 0.03 * Math.sin(a * 5 + 1) + 0.015 * Math.sin(a * 11)
    const edge = i === 0 || i === around ? 0.96 : 1, vein = i % 3 ? 0.92 : 1.12
    positions.push(Math.cos(a) * r * wave * edge, Math.sin(a) * r * wave * edge, z * (1 + 0.5 * Math.sin(a * 3 + 0.5)))
    shades.push(vein, vein, vein * (r === 1 ? 1.15 : 0.95))
  }
  const row = around + 1
  for (let i = 0; i < around; i++) {
    index.push(0, 1 + i, 2 + i)
    for (let k = 0; k + 1 < rows.length; k++) { const a = 1 + k * row + i; index.push(a, a + row, a + 1, a + 1, a + row, a + row + 1) }
  }
  return meshed(positions, index, shades)
}

/** An open lotus bloom of about unit radius: cupped petals in three whorls around a golden heart. */
function lotusBloomGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = []
  const whorls: [number, number, number, number][] = [[9, 1, 0.42, 0], [8, 0.9, 0.85, 0.35], [6, 0.72, 1.18, 0.1]]
  for (const [count, size, raise, turn] of whorls) for (let k = 0; k < count; k++) {
    const positions: number[] = [], shades: number[] = [], index: number[] = [], rows = 5
    for (let row = 0; row <= rows; row++) {
      const t = row / rows, w = row === rows ? 0 : 0.27 * Math.sin(Math.PI * (0.13 + 0.8 * t)) ** 0.85, up = raise * (0.5 + 0.65 * t), pink = t ** 1.6
      for (const side of [-1, 0, 1]) {
        positions.push(side * w * size, t * Math.cos(up) * size, t * Math.sin(up) * size + (side ? w * 0.4 : 0) * size)
        shades.push(1, 1 - 0.2 * pink, 1 - 0.08 * pink)
      }
    }
    for (let row = 0; row < rows; row++) for (let side = 0; side < 2; side++) { const a = row * 3 + side, b = a + 3; index.push(a, a + 1, b, a + 1, b + 1, b) }
    const petal = meshed(positions, index, shades)
    petal.rotateZ(k / count * Math.PI * 2 + turn)
    parts.push(petal)
  }
  const heart = new THREE.CylinderGeometry(0.17, 0.1, 0.24, 12, 1).rotateX(Math.PI / 2).translate(0, 0, 0.14)
  heart.deleteAttribute('uv')
  heart.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: heart.getAttribute('position').count }, () => [0.95, 0.72, 0.2]).flat(), 3))
  parts.push(heart)
  const bloom = mergeGeometries(parts, false)!
  parts.forEach(part => part.dispose())
  return bloom
}

/** A small open flower of unit radius: five notched petals, a yellow eye. */
function blossomGeometry(): THREE.BufferGeometry {
  const positions = [0, 0, 0], shades = [0.95, 0.72, 0.25], index: number[] = []
  for (let k = 0; k < 5; k++) {
    const a = k / 5 * Math.PI * 2, n = positions.length / 3
    for (const [turn, r, z] of [[-0.2, 0.2, 0.02], [0.2, 0.2, 0.02], [-0.52, 0.82, 0.2], [0, 0.92, 0.12], [0.52, 0.82, 0.2]]) {
      positions.push(Math.cos(a + turn) * r, Math.sin(a + turn) * r, z)
      const shade = r > 0.5 ? 1 : 0.82
      shades.push(shade, shade, shade)
    }
    index.push(0, n, n + 1, n, n + 2, n + 3, n, n + 3, n + 1, n + 1, n + 3, n + 4)
  }
  return meshed(positions, index, shades)
}

/** A six-sided turned stone; `lift` raises the corners of a row, as on a temple roof. */
function sixSided(rows: readonly (readonly [number, number, number?])[]): THREE.BufferGeometry {
  const positions: number[] = [], index: number[] = []
  for (const [r, z, lift = 0] of rows) for (let i = 0; i < 12; i++) {
    const a = i * Math.PI / 6, corner = i % 2 === 0, reach = corner ? r : r * Math.cos(Math.PI / 6)
    positions.push(Math.cos(a) * reach, Math.sin(a) * reach, z + (corner ? lift : 0))
  }
  for (let k = 0; k + 1 < rows.length; k++) for (let i = 0; i < 12; i++) {
    const a = k * 12 + i, b = k * 12 + (i + 1) % 12
    index.push(a, b, a + 12, b, b + 12, a + 12)
  }
  const smooth = new THREE.BufferGeometry()
  smooth.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  smooth.setIndex(index)
  const cut = smooth.toNonIndexed()
  smooth.dispose()
  cut.computeVertexNormals()
  return cut
}

const roundTurned = (rows: readonly (readonly [number, number])[]) => {
  const lathe = new THREE.LatheGeometry(rows.map(([r, z]) => new THREE.Vector2(Math.max(r, 1e-4), z)), 24).rotateX(Math.PI / 2)
  lathe.deleteAttribute('uv')
  const geometry = lathe.toNonIndexed()
  lathe.dispose()
  return geometry
}

/** A stone lantern (tōrō), 1 m tall: step, post, table, light box, roof and jewel. */
function lanternGeometry(): THREE.BufferGeometry {
  const parts = [
    sixSided([[0.25, -0.15], [0.25, 0.05], [0.236, 0.068], [0.19, 0.072], [0.18, 0.1], [0.13, 0.13], [0.1, 0.135]]),
    roundTurned([[0.092, 0.12], [0.092, 0.145], [0.076, 0.16], [0.069, 0.29], [0.084, 0.296], [0.087, 0.312], [0.084, 0.328], [0.069, 0.334], [0.074, 0.45], [0.09, 0.465], [0.09, 0.48]]),
    sixSided([[0.095, 0.47], [0.15, 0.5], [0.212, 0.538], [0.218, 0.548], [0.218, 0.578], [0.206, 0.59], [0.1, 0.592]]),
    sixSided([[0.142, 0.588], [0.142, 0.618], [0.118, 0.622], [0.118, 0.61]]),
    sixSided([[0.118, 0.735], [0.118, 0.716], [0.142, 0.72], [0.142, 0.752]]),
    sixSided([[0.1, 0.742], [0.2, 0.744, 0.012], [0.285, 0.752, 0.03], [0.292, 0.77, 0.034], [0.276, 0.786, 0.032], [0.19, 0.82, 0.014], [0.11, 0.862, 0.004], [0.064, 0.888], [0.05, 0.892]]),
    roundTurned([[0.05, 0.885], [0.058, 0.9], [0.046, 0.912], [0.034, 0.918], [0.05, 0.94], [0.052, 0.956], [0.04, 0.976], [0.018, 0.992], [0, 1.004]]),
  ]
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3
    const post = new THREE.BoxGeometry(0.034, 0.046, 0.12).toNonIndexed()
    post.deleteAttribute('uv')
    parts.push(post.rotateZ(a).translate(Math.cos(a) * 0.12, Math.sin(a) * 0.12, 0.668))
  }
  const lantern = mergeGeometries(parts, false)!
  parts.forEach(part => part.dispose())
  return lantern
}

/** Leaves lit mostly as part of their crown (`aCrown`), with a soft `glow` of sun shining through them. */
function createLeafMaterial(name: string, roughness: number, glow: number): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness, metalness: 0, side: THREE.DoubleSide, vertexColors: true, envMapIntensity: 0.65 })
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nattribute vec3 aCrown;\nvarying vec3 vCrown;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCrown = normalMatrix * aCrown;')
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vCrown;')
      // A leaf is shaded mostly as a piece of its crown's rounded surface.
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        normal = normalize(normal * (dot(normal, vCrown) < 0.0 ? -0.55 : 0.55) + normalize(vCrown));`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        // Sunlight transmitted through thin leaves.
        #if NUM_DIR_LIGHTS > 0
          float backLit = max(0.0, 0.25 - dot(normal, directionalLights[0].direction));
          reflectedLight.directDiffuse += diffuseColor.rgb * directionalLights[0].color * backLit * ${glow.toFixed(2)};
        #endif`)
  }
  material.customProgramCacheKey = () => `garden-foliage-v2-${glow}`
  material.name = name
  return material
}

/**
 * A lotus around its root on the water: floating pads about a metre across,
 * with one or two blooms. A pad that would not lie `clear` is left out.
 */
export function lotusGeometry(s: number, seed: number, clear: (x: number, y: number, r: number) => boolean): THREE.BufferGeometry {
  const roll = dice(seed), parts: THREE.BufferGeometry[] = [], placed: { x: number; y: number; r: number }[] = []
  const put = (geometry: THREE.BufferGeometry, at: V3, size: number, color: THREE.Color, tilt = 0) => {
    const turn = new THREE.Quaternion().setFromUnitVectors(Z, vec(roll(-tilt, tilt), roll(-tilt, tilt), 1).normalize()).multiply(new THREE.Quaternion().setFromAxisAngle(Z, roll(0, 6.283)))
    const shades = geometry.getAttribute('color')
    for (let i = 0; i < shades.count; i++) shades.setXYZ(i, shades.getX(i) * color.r, shades.getY(i) * color.g, shades.getZ(i) * color.b)
    parts.push(geometry.applyMatrix4(new THREE.Matrix4().compose(at, turn, vec(size, size, size))))
  }
  const green = new THREE.Color('#7f9a66'), olive = new THREE.Color('#9aa36a')
  for (let tries = 0; tries < 90 && placed.length < 7; tries++) {
    const r = (placed.length < 2 ? roll(0.17, 0.22) : roll(0.09, 0.16)) * s, a = roll(0, 6.283), d = Math.sqrt(roll()) * 0.46 * s, x = Math.cos(a) * d, y = Math.sin(a) * d
    if (!clear(x, y, r) || placed.some(pad => Math.hypot(pad.x - x, pad.y - y) < (pad.r + r) * 0.98)) continue
    placed.push({ x, y, r })
    put(lotusPadGeometry(), vec(x, y, 0.008 + 0.002 * placed.length), r, green.clone().lerp(olive, roll(0, 1)).multiplyScalar(roll(0.9, 1.1)), 0.015)
  }
  placed.slice(0, s > 0.75 ? 2 : 1).forEach((pad, k) => {
    const a = Math.atan2(pad.y, pad.x) + 2.4, size = roll(0.1, 0.125) * s * (k ? 0.75 : 1), tall = roll(0.05, 0.09) * s
    const at = vec(pad.x + Math.cos(a) * pad.r * 0.85, pad.y + Math.sin(a) * pad.r * 0.85, tall)
    const stem = new THREE.CylinderGeometry(0.008 * s, 0.008 * s, tall, 5, 1, true).rotateX(Math.PI / 2)
    stem.deleteAttribute('uv')
    stem.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(stem.getAttribute('position').count * 3).fill(1), 3))
    put(stem, vec(at.x, at.y, tall / 2), 1, green)
    put(lotusBloomGeometry(), at, size, new THREE.Color('#fbf1ee'), 0.15)
  })
  const plant = mergeGeometries(parts, false)!
  parts.forEach(part => part.dispose())
  plant.setAttribute('aCrown', new THREE.Float32BufferAttribute(Array.from({ length: plant.getAttribute('position').count }, () => [0, 0, 1]).flat(), 3))
  return plant
}

/** The garden's lotus, each plant one mesh of its own: it rests on the bed until water comes and lifts it. */
export class GardenLotus {
  readonly group = new THREE.Group()
  private readonly material = createLeafMaterial('lotus', 0.6, 0.16)
  private readonly plants: { mesh: THREE.Mesh; texels: number[]; rest: number; shadow: number }[] = []
  private time = 0

  constructor(layout: GardenLayout, { grid, bed }: SurfacePlan) {
    this.group.name = 'garden-lotus'
    // Drawn after the water, which would otherwise show them again, bent, as if they lay on its bed.
    this.material.transparent = this.material.forceSinglePass = true
    layout.design.plants.forEach(({ kind, at: [x, y], scale }, i) => {
      const pool = kind === 'lotus' && layout.pools.find(({ region }) => regionContains(region, [x, y]))
      if (!pool) return
      const inside = (at: Vec2) => regionContains(pool.region, at)
      const ring = (px: number, py: number, r: number) => Array.from({ length: 12 }, (_, k): Vec2 => [x + px + Math.cos(k / 6 * Math.PI) * r, y + py + Math.sin(k / 6 * Math.PI) * r])
      // Clear of the walls, and of a brass drain that would stand through a resting pad.
      const drain = layout.edges.find(edge => edge.a === pool.index && edge.kind === 'drain')?.points[0]
      const clear = (px: number, py: number, r: number) => ring(px, py, r * 1.05).every(inside) && !(drain && Math.hypot(x + px - drain[0], y + py - drain[1]) < r + 0.18)
      const mesh = new THREE.Mesh(lotusGeometry(scale, 17 + i * 31, clear), this.material)
      const under: Vec2[] = [[x, y], ...ring(0, 0, 0.45 * scale).filter(inside)]
      const texels = under.map(([px, py]) => Math.floor((py - grid.y0) / grid.cell) * grid.width + Math.floor((px - grid.x0) / grid.cell))
      const rest = bed[texels[0]] + 0.015
      mesh.name = 'lotus'; mesh.castShadow = true; mesh.receiveShadow = true
      mesh.position.set(x, y, rest)
      this.group.add(mesh)
      this.plants.push({ mesh, texels, rest, shadow: rest })
    })
  }

  /** Returns whether a plant has moved far enough since its last shadow to need a new one. */
  update({ time, surface }: GardenSnapshot['garden']): boolean {
    // Pads lie on the highest water under them (a drain draws its own down) and
    // follow the level, not its ripples; a restart sets them down at once.
    const ease = time < this.time ? 1 : 1 - Math.exp((this.time - time) / 0.8)
    this.time = time
    let moved = false
    for (const plant of this.plants) {
      const { position } = plant.mesh, wet = plant.texels.filter(t => surface[t * 4 + 1] > 0)
      position.z += (Math.max(plant.rest, ...wet.map(t => surface[t * 4])) - position.z) * ease
      if (Math.abs(position.z - plant.shadow) < 0.004) continue
      plant.shadow = position.z
      moved = true
    }
    return moved
  }

  dispose(): void {
    for (const { mesh } of this.plants) mesh.geometry.dispose()
    this.material.dispose()
  }
}

interface Batch { matrices: number[]; colors: number[]; crowns: number[] }
const batch = (): Batch => ({ matrices: [], colors: [], crowns: [] })

/**
 * Garden planting: pruned pines, maples, cypresses, olives, low shrubs,
 * grasses, flowers, ferns, boulders and stone lanterns. Every kind of
 * leaf is one instanced mesh and all wood is one merged mesh, so a whole
 * garden costs a handful of draw calls; leaves are lit as part of their
 * crown, with a soft back-light for sun shining through them.
 */
/** Low planting grows as soft rounded clumps (see tufts.ts). */
const TUFTS: Partial<Record<PlantKind, TuftKind>> = { grass: 'grass', fern: 'fern', rosemary: 'shrub', flowers: 'flowers' }

export class GardenPlants {
  readonly group = new THREE.Group()
  private readonly batches = new Map<string, Batch>()
  private readonly tufts = new Map<string, { kind: TuftKind; variant: number; list: TuftPlacement[] }>()
  private readonly wood = { positions: [] as number[], normals: [] as number[], colors: [] as number[], index: [] as number[] }
  private readonly disposables: { dispose(): void }[] = []
  private readonly frame = new THREE.Matrix4()
  private readonly turn = new THREE.Quaternion()
  private readonly roll = new THREE.Quaternion()

  constructor() { this.group.name = 'garden-planting' }

  /** One leaf (or stone, bloom, …): its +Z along `direction`, rolled about it. */
  private put(kind: string, at: V3, direction: V3, roll: number, scale: V3, color: THREE.Color, crown: V3 = Z) {
    let target = this.batches.get(kind)
    if (!target) this.batches.set(kind, target = batch())
    this.turn.setFromUnitVectors(Z, direction.clone().normalize()).multiply(this.roll.setFromAxisAngle(Z, roll))
    target.matrices.push(...this.frame.compose(at, this.turn, scale).elements)
    target.colors.push(color.r, color.g, color.b)
    target.crowns.push(crown.x, crown.y, crown.z)
  }

  /** A tapering, gently knotted limb through `points`. */
  private limb(points: readonly V3[], from: number, to: number, color: THREE.Color, segments = 7) {
    const curve = points.length > 2 ? new THREE.CatmullRomCurve3(points.slice()) : new THREE.LineCurve3(points[0], points[1])
    const steps = points.length > 2 ? (points.length - 1) * 5 : 1, { positions, normals, colors, index } = this.wood
    const across = vec(1, 0, 0)
    const base = positions.length / 3
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, p = curve.getPoint(t), tangent = curve.getTangent(t)
      if (i === 0 && Math.abs(tangent.x) > 0.8) across.set(0, 1, 0)
      across.addScaledVector(tangent, -across.dot(tangent)).normalize()
      const up = tangent.clone().cross(across), r = from + (to - from) * t ** 0.85
      for (let k = 0; k < segments; k++) {
        const a = k / segments * Math.PI * 2, c = Math.cos(a), s = Math.sin(a), knot = 1 + 0.1 * Math.sin(i * 1.7 + k * 2.3)
        const nx = across.x * c + up.x * s, ny = across.y * c + up.y * s, nz = across.z * c + up.z * s
        positions.push(p.x + nx * r * knot, p.y + ny * r * knot, p.z + nz * r * knot)
        normals.push(nx, ny, nz)
        const shade = 0.82 + 0.3 * Math.abs(Math.sin(k * 2.1 + i * 0.9))
        colors.push(color.r * shade, color.g * shade, color.b * shade)
      }
    }
    for (let i = 0; i < steps; i++) for (let k = 0; k < segments; k++) {
      const a = base + i * segments + k, b = base + i * segments + (k + 1) % segments
      index.push(a, b, a + segments, b, b + segments, a + segments)
    }
  }

  /**
   * Plant one at (x, y, z). `ground` follows uneven ground for kinds that
   * spread; without it everything stands level at z.
   */
  add(kind: Exclude<PlantKind, 'lotus'>, x: number, y: number, z: number, scale: number, seed: number, ground: (x: number, y: number) => number = () => z): void {
    const tuft = TUFTS[kind]
    if (tuft) {
      for (const placement of tuftGroup(tuft, x, y, ground, scale, seed)) {
        const key = `${tuft}-${placement.variant}`, clumps = this.tufts.get(key)
        if (clumps) clumps.list.push(placement)
        else this.tufts.set(key, { kind: tuft, variant: placement.variant, list: [placement] })
      }
      return
    }
    const root = vec(x, y, z), roll = dice(seed)
    if (kind === 'stones') this.stones(root, scale, roll, ground)
    else if (kind === 'pine') this.pine(root, scale, roll)
    else if (kind === 'maple') this.maple(root, scale, roll)
    else if (kind === 'cypress') this.cypress(root, scale, roll)
    else if (kind === 'olive') this.olive(root, scale, roll)
    else if (kind === 'rosemary') this.rosemary(root, scale, roll, ground)
    else if (kind === 'grass') this.grass(root, scale, roll)
    else if (kind === 'flowers') this.flowers(root, scale, roll, ground)
    else if (kind === 'lantern') this.lantern(root, scale, roll)
    else this.fern(root, scale, roll)
  }

  /** A cloud-pruned pine, about 1.7 m: a winding trunk with flat pads of needles. */
  private pine(root: V3, s: number, roll: ReturnType<typeof dice>) {
    const bark = new THREE.Color('#75604c'), heading = roll(0, 6.283), out = vec(Math.cos(heading), Math.sin(heading), 0), side = vec(-out.y, out.x, 0)
    const trunkAt = (t: number) => root.clone().addScaledVector(out, s * (0.3 * Math.sin(t * 3.6) + 0.1 * t)).addScaledVector(side, s * 0.13 * Math.sin(t * 6.2 + 0.6) * (1 - t * 0.4)).add(vec(0, 0, s * (1.42 * t - 0.06 * Math.sin(t * 6.28))))
    const spine = Array.from({ length: 8 }, (_, i) => trunkAt(i / 7))
    this.limb([root.clone().add(vec(0, 0, -0.16 * s)), ...spine], 0.088 * s, 0.026 * s, bark, 9)
    for (let k = 0; k < 4; k++) { const a = heading + k * 1.57 + 0.5; this.limb([root.clone().add(vec(0, 0, 0.09 * s)), root.clone().add(vec(Math.cos(a) * 0.09 * s, Math.sin(a) * 0.09 * s, 0)), root.clone().add(vec(Math.cos(a) * 0.2 * s, Math.sin(a) * 0.2 * s, -0.07 * s))], 0.055 * s, 0.02 * s, bark, 6) }
    const pads: { at: V3; r: number }[] = [{ at: trunkAt(1).add(vec(0, 0, 0.04 * s)), r: 0.29 * s }]
    let azimuth = heading + 1.1
    for (const [t, reach, r] of [[0.4, 0.62, 0.3], [0.52, 0.5, 0.27], [0.64, 0.5, 0.27], [0.75, 0.4, 0.23], [0.86, 0.3, 0.2]]) {
      azimuth += 2.3 + roll(-0.35, 0.35)
      const from = trunkAt(t), length = reach * s * roll(0.9, 1.12), dir = vec(Math.cos(azimuth), Math.sin(azimuth), 0), bend = vec(-dir.y, dir.x, 0).multiplyScalar(roll(-0.12, 0.12) * s)
      const tip = from.clone().addScaledVector(dir, length).add(vec(0, 0, roll(-0.02, 0.07) * s))
      this.limb([from, from.clone().lerp(tip, 0.4).add(bend).add(vec(0, 0, -0.05 * s)), from.clone().lerp(tip, 0.75).addScaledVector(bend, 0.5).add(vec(0, 0, -0.03 * s)), tip], 0.036 * s, 0.014 * s, bark, 6)
      pads.push({ at: tip, r: r * s * roll(0.92, 1.1) })
    }
    const dark = new THREE.Color('#4d5d3a'), light = new THREE.Color('#758450')
    for (const pad of pads) {
      const lobes = 3 + (pad.r > 0.25 * s ? 1 : 0), start = roll(0, 6.283)
      for (let i = 0; i < lobes; i++) {
        // One broad cushion with smaller ones budding from its rim.
        const a = start + i * 6.283 / (lobes - 1), r = i ? pad.r * roll(0.52, 0.66) : pad.r * 0.84, far = i ? pad.r * 0.62 : 0
        const c = pad.at.clone().add(vec(Math.cos(a) * far, Math.sin(a) * far, (i ? -0.02 : 0.015) * s)), high = r * 0.5
        this.put('foliage-cushions', c, Z, roll(0, 6.283), vec(r, r, high), dark.clone().multiplyScalar(roll(0.85, 1)), Z)
        const count = Math.round(46 * (r / (0.25 * s)) ** 2) + 10
        for (let k = 0; k < count; k++) {
          const u = 1 - (k + 0.5) / count * 1.12, f = k * 2.399963 + i, w = Math.sqrt(Math.max(0, 1 - u * u))
          const d = vec(Math.cos(f) * w, Math.sin(f) * w, u)
          const normal = vec(d.x * 0.7, d.y * 0.7, Math.max(0.1, d.z) + 0.25).normalize()
          const at = c.clone().add(vec(d.x * r * 0.97, d.y * r * 0.97, u > 0 ? u * high * 0.95 : u * high * 0.4))
          const tall = 0.082 * s * roll(0.8, 1.25)
          this.put('pine-needles', at, normal.clone().add(vec(roll(-0.25, 0.25), roll(-0.25, 0.25), 0.25)), roll(0, 6.283), vec(tall, tall, tall), dark.clone().lerp(light, Math.min(1, Math.max(0, 0.25 + 0.65 * u + roll(-0.2, 0.2)))), normal)
        }
      }
    }
  }

  /** A Japanese maple, about 1.8 m: forking grey limbs under airy tiers of rust-red leaves. */
  private maple(root: V3, s: number, roll: ReturnType<typeof dice>) {
    const bark = new THREE.Color('#857668'), warm = new THREE.Color('#b5613c'), deep = new THREE.Color('#8a3a30'), gold = new THREE.Color('#c99355')
    const heart = root.clone().add(vec(0, 0, 1.2 * s)), sprays: { at: V3; r: number }[] = []
    const grow = (from: V3, direction: V3, length: number, radius: number, level: number) => {
      const bow = vec(roll(-1, 1), roll(-1, 1), roll(-0.2, 0.6)).multiplyScalar(length * 0.13)
      const tip = from.clone().addScaledVector(direction, length)
      this.limb([from, from.clone().lerp(tip, 0.5).add(bow), tip], radius, radius * 0.6, bark, level ? 6 : 5)
      if (level <= 1) sprays.push({ at: tip, r: (level ? 0.24 : 0.3) * s * roll(0.85, 1.15) })
      if (!level) return
      const forks = level === 3 ? 3 : 2, start = roll(0, 6.283)
      for (let k = 0; k < forks; k++) {
        const a = start + k * 6.283 / forks + roll(-0.4, 0.4), flare = level === 3 ? 0.75 : 0.95
        const next = direction.clone().multiplyScalar(0.75).add(vec(Math.cos(a) * flare, Math.sin(a) * flare, level === 3 ? 0.35 : 0.08)).normalize()
        grow(tip, next, length * roll(0.62, 0.8), radius * 0.62, level - 1)
      }
    }
    const lean = vec(roll(-0.22, 0.22), roll(-0.22, 0.22), 1).normalize()
    this.limb([root.clone().add(vec(0, 0, -0.15 * s)), root.clone().addScaledVector(lean, 0.12 * s)], 0.075 * s, 0.052 * s, bark, 8)
    grow(root.clone().addScaledVector(lean, 0.1 * s), lean, 0.52 * s, 0.053 * s, 3)
    for (const { at, r } of sprays) {
      const count = Math.round(56 * (r / (0.27 * s)) ** 2), own = roll(0, 1)
      for (let k = 0; k < count; k++) {
        const a = k * 2.399963 + own * 6, d = Math.sqrt((k + 0.5) / count) * r * roll(0.85, 1.15)
        const place = at.clone().add(vec(Math.cos(a) * d, Math.sin(a) * d, (roll(-0.24, 0.3) - 0.35 * (d / r) ** 2) * r))
        const crown = place.clone().sub(heart).multiplyScalar(1 / s).add(vec(0, 0, 0.7)).normalize()
        const size = 0.092 * s * roll(0.75, 1.2)
        // Leaves lie nearly level, tips drooping outwards.
        const color = deep.clone().lerp(warm, Math.min(1, Math.max(0, own * 0.5 + roll(0, 0.7)))).lerp(gold, roll(0, 1) > 0.9 ? 0.5 : 0)
        const out = vec(Math.cos(a + roll(-0.8, 0.8)), Math.sin(a + roll(-0.8, 0.8)), roll(-0.65, 0.05))
        this.put('maple-leaves', place, out, roll(-0.5, 0.5) + Math.PI, vec(size, size, size), color, crown)
      }
    }
  }

  /** An Italian cypress, about 2.2 m: a slim dark flame. */
  private cypress(root: V3, s: number, roll: ReturnType<typeof dice>) {
    const dark = new THREE.Color('#3e4d34'), light = new THREE.Color('#65774a'), tall = 2.2 * s, foot = 0.12 * s
    this.limb([root.clone().add(vec(0, 0, -0.15 * s)), root.clone().add(vec(0, 0, 0.4 * s))], 0.05 * s, 0.04 * s, new THREE.Color('#6f5b49'))
    const radius = (t: number) => 0.205 * s * Math.sin(Math.PI * (0.13 + 0.87 * t) ** 0.72) ** 0.8
    // Stacked cushions fill the inside; upright sprays make the surface.
    for (let k = 0; k < 9; k++) {
      const t = (k + 0.3) / 9.6, r = radius(t) * 0.86
      this.put('foliage-cushions', root.clone().add(vec(0, 0, foot + t * tall)), Z, k * 1.9, vec(r, r, tall / 9 * 1.15), dark.clone().multiplyScalar(0.8), Z)
    }
    const count = 460
    for (let k = 0; k < count; k++) {
      const t = ((k + 0.5) / count) ** 1.12, a = k * 2.399963, r = radius(t) * (1 + 0.08 * Math.sin(a * 3 + t * 9)) * roll(0.86, 1.02)
      const out = vec(Math.cos(a), Math.sin(a), 0), size = (0.17 - 0.05 * t) * s * roll(0.8, 1.2)
      this.put('sprays', root.clone().addScaledVector(out, r).add(vec(0, 0, foot + t * tall - 0.05 * s)), vec(out.x * 0.24, out.y * 0.24, 1), roll(0, 6.283), vec(size * 0.62, size * 0.62, size), dark.clone().lerp(light, roll(0, 0.85)), vec(out.x, out.y, 0.35).normalize())
    }
  }

  /** An old olive, about 1.5 m: a twisted trunk and a loose, silvery crown. */
  private olive(root: V3, s: number, roll: ReturnType<typeof dice>) {
    const bark = new THREE.Color('#8b7c69'), grey = new THREE.Color('#97a183'), green = new THREE.Color('#6c7a4f'), heading = roll(0, 6.283)
    const at = (r: number, a: number, h: number) => root.clone().add(vec(Math.cos(heading + a) * r * s, Math.sin(heading + a) * r * s, h * s))
    const crotch = at(0.1, 0.8, 0.46)
    this.limb([at(0, 0, -0.14), at(0.02, 0, 0.05), at(0.07, 0.2, 0.25), crotch], 0.1 * s, 0.06 * s, bark, 9)
    const heart = at(0.08, 0.8, 0.98)
    for (let k = 0; k < 5; k++) {
      const a = k * 1.2566 + roll(-0.3, 0.3), reach = roll(0.26, 0.42), tip = at(reach, a, roll(0.86, 1.16))
      const knee = crotch.clone().lerp(tip, 0.45).add(vec(roll(-0.06, 0.06) * s, roll(-0.06, 0.06) * s, -0.04 * s))
      this.limb([crotch, knee, tip], 0.042 * s, 0.012 * s, bark, 6)
      for (let j = 0; j < 16; j++) {
        // Twigs radiate through a rounded crown, carrying paired leaves.
        const f = roll(0, 6.283), u = roll(-0.45, 1), w = Math.sqrt(1 - u * u), d = vec(Math.cos(f) * w, Math.sin(f) * w, u)
        const start = tip.clone().lerp(knee, roll(0, 0.35)), end = start.clone().addScaledVector(d, roll(0.16, 0.27) * s)
        this.limb([start, end], 0.005 * s, 0.0025 * s, bark, 3)
        for (let n = 0; n < 11; n++) {
          const t = (n + 1) / 11, place = start.clone().lerp(end, t), q = f + n * 2.4, crown = place.clone().sub(heart).add(vec(0, 0, 0.12 * s)).normalize()
          const size = 0.1 * s * roll(0.75, 1.15)
          const depth = Math.min(1, place.distanceTo(heart) / (0.5 * s))
          this.put('leaves', place, d.clone().multiplyScalar(0.7).add(vec(Math.cos(q), Math.sin(q), roll(-0.3, 0.6)).multiplyScalar(0.8)), roll(0, 6.283), vec(size, size, size), green.clone().lerp(grey, roll(0.1, 1)).multiplyScalar(0.55 + 0.5 * depth), crown)
        }
      }
    }
  }

  /** A rosemary cushion, about half a metre. */
  private rosemary(root: V3, s: number, roll: ReturnType<typeof dice>, ground: (x: number, y: number) => number) {
    const dark = new THREE.Color('#52633f'), light = new THREE.Color('#8b9a70'), bloom = new THREE.Color('#a9a6cf')
    this.put('foliage-cushions', root.clone().add(vec(0, 0, 0.03 * s)), Z, roll(0, 6.283), vec(0.19 * s, 0.19 * s, 0.27 * s), dark.clone().multiplyScalar(0.7), Z)
    for (let k = 0; k < 230; k++) {
      const u = 1 - (k + 0.5) / 230 * 1.04, a = k * 2.399963, w = Math.sqrt(Math.max(0, 1 - u * u)), out = vec(Math.cos(a) * w, Math.sin(a) * w, u), r = roll(0.17, 0.235) * s
      const px = root.x + out.x * r, py = root.y + out.y * r, size = roll(0.09, 0.165) * s
      const at = vec(px, py, Math.max(root.z + u * 0.28 * s, ground(px, py)))
      this.put('sprays', at, vec(out.x * 0.95, out.y * 0.95, 0.45 + 0.6 * Math.max(0, u)), roll(0, 6.283), vec(size * 0.45, size * 0.45, size), roll() > 0.95 ? bloom : dark.clone().lerp(light, roll(0, 1)), out.clone().add(vec(0, 0, 0.3)).normalize())
    }
  }

  /** A clump of ornamental grass, about 0.7 m, with a few pale plumes. */
  private grass(root: V3, s: number, roll: ReturnType<typeof dice>) {
    const green = new THREE.Color('#8f9b68'), straw = new THREE.Color('#cfc08d'), plume = new THREE.Color('#e4d6b6')
    for (let k = 0; k < 105; k++) {
      const a = k * 2.399963, inner = Math.sqrt((k + 0.5) / 105), length = roll(0.48, 0.82) * s * (1.06 - 0.3 * inner), out = vec(Math.cos(a), Math.sin(a), 0)
      const at = root.clone().addScaledVector(out, 0.085 * s * inner).add(vec(0, 0, -0.02 * s))
      this.put('blades', at, vec(out.x * 0.42 * inner, out.y * 0.42 * inner, 1), a - Math.PI / 2 + roll(-0.4, 0.4), vec(0.02 * s, length, length), green.clone().lerp(straw, roll(0, 0.9) ** 1.5), vec(out.x * 0.5, out.y * 0.5, 0.8).normalize())
    }
    for (let k = 0; k < 6; k++) {
      const a = roll(0, 6.283), lean = roll(0.08, 0.24), foot = root.clone(), top = root.clone().add(vec(Math.cos(a) * lean * s, Math.sin(a) * lean * s, roll(0.72, 0.92) * s))
      const middle = foot.clone().lerp(top, 0.55).add(vec(-Math.cos(a) * 0.03 * s, -Math.sin(a) * 0.03 * s, 0.03 * s)), along = top.clone().sub(middle).normalize()
      this.limb([foot, middle, top], 0.004 * s, 0.0025 * s, straw, 3)
      for (let j = 0; j < 9; j++) this.put('sprays', top.clone().addScaledVector(along, (j / 9 - 0.7) * 0.2 * s), along, j * 1.1, vec(0.04 * s, 0.04 * s, 0.085 * s * (1.1 - j / 14)), plume.clone().multiplyScalar(roll(0.9, 1.08)), along)
    }
  }

  /** A low drift of white and lavender flowers, about half a metre across. */
  private flowers(root: V3, s: number, roll: ReturnType<typeof dice>, ground: (x: number, y: number) => number) {
    const green = new THREE.Color('#7d8c58'), palette = ['#f6f2ea', '#f3eef4', '#b9abd8', '#a596cc', '#efe6f2'].map(name => new THREE.Color(name))
    const spot = () => { const a = roll(0, 6.283), r = Math.sqrt(roll()) * 0.27 * s, px = root.x + Math.cos(a) * r, py = root.y + Math.sin(a) * r; return { a, r, at: vec(px, py, ground(px, py) - 0.01) } }
    const domed = (r: number) => 0.13 * s * Math.sqrt(Math.max(0, 1 - (r / (0.31 * s)) ** 2))
    for (let k = 0; k < 120; k++) {
      const { a, r, at } = spot(), size = roll(0.07, 0.125) * s, lean = 0.25 + r / (0.27 * s)
      at.z += domed(r) * roll(0.1, 0.8)
      const out = vec(Math.cos(a) * lean + roll(-0.6, 0.6), Math.sin(a) * lean + roll(-0.6, 0.6), roll(0.4, 1))
      this.put('leaves', at, out, roll(0, 6.283), vec(size * 1.7, size, size), green.clone().multiplyScalar(roll(0.7, 1.12)), vec(Math.cos(a) * lean * 0.6, Math.sin(a) * lean * 0.6, 1).normalize())
    }
    const drift = Math.floor(roll(0, 5))
    for (let k = 0; k < 46; k++) {
      const { a, r, at } = spot(), tall = domed(r) + roll(0.035, 0.085) * s, lean = 0.35 * r / (0.27 * s)
      const head = at.clone().add(vec(Math.cos(a) * lean * tall, Math.sin(a) * lean * tall, tall)), face = vec(Math.cos(a) * lean * 1.6 + roll(-0.25, 0.25), Math.sin(a) * lean * 1.6 + roll(-0.25, 0.25), 1)
      this.limb([at, head], 0.0035 * s, 0.0025 * s, green, 3)
      const size = roll(0.028, 0.046) * s
      this.put('blossoms', head, face, roll(0, 6.283), vec(size, size, size), palette[k % 4 ? drift : (drift + k) % 5], Z)
    }
  }

  private lantern(root: V3, s: number, roll: ReturnType<typeof dice>) {
    this.put('stone-lanterns', root, Z, roll(-0.3, 0.3), vec(s, s, s), new THREE.Color('#b3ab9c'))
    this.put('lantern-light', root.clone().add(vec(0, 0, 0.668 * s)), Z, 0, vec(s, s, s), new THREE.Color('#ffd9a0'))
  }

  /** A fern, about 0.9 m across: arching fronds unrolling from one crown. */
  private fern(root: V3, s: number, roll: ReturnType<typeof dice>) {
    const base = new THREE.Color('#7f9360'), stalk = new THREE.Color('#7c7a4a')
    const fronds = 12
    for (let k = 0; k < fronds; k++) {
      const a = k * 2.399963 + roll(-0.2, 0.2), young = k >= 8, length = (young ? roll(0.24, 0.42) : roll(0.4, 0.64)) * s, out = vec(Math.cos(a), Math.sin(a), 0), side = vec(-out.y, out.x, 0)
      const rise = young ? 1.15 : 0.82, sag = (young ? 0.45 : 0.72) * roll(0.8, 1.2), sway = roll(-0.3, 0.3)
      const at = (t: number) => root.clone().addScaledVector(out, length * t * (young ? 0.55 : 0.92)).addScaledVector(side, sway * length * t * t).add(vec(0, 0, length * (rise * t - sag * t * t)))
      this.limb([at(0), at(0.3), at(0.65), at(1)], 0.0055 * s, 0.002 * s, stalk, 4)
      for (let n = 0; n < 19; n++) {
        const t = 0.14 + 0.85 * n / 18, p = at(t), along = at(Math.min(1, t + 0.02)).sub(at(t - 0.02)).normalize()
        const reach = 0.17 * s * Math.min(1, (t - 0.02) / 0.22) ** 0.6 * (1 - t) ** 0.62 * (young ? 0.7 : 1) * roll(0.88, 1.1) + 0.012 * s
        const top = along.clone().cross(side).negate(), tint = base.clone().multiplyScalar(roll(0.85, 1.12) * (0.75 + 0.35 * t))
        for (const sign of [-1, 1]) {
          const direction = side.clone().multiplyScalar(sign).addScaledVector(along, 0.42).add(vec(0, 0, -0.12))
          this.put('fern-leaflets', p, direction, Math.PI, vec(Math.min(reach * 0.75, 0.075 * s), reach, reach), tint, vec(out.x * 0.35, out.y * 0.35, 1).addScaledVector(top, 0.2).normalize())
        }
      }
    }
  }

  /** A settled group of boulders: one large, one leaning on it, a few small. */
  private stones(root: V3, s: number, roll: ReturnType<typeof dice>, ground: (x: number, y: number) => number) {
    const heading = roll(0, 6.283), tone = roll(0.92, 1.05)
    const sizes = [0.34, 0.22, 0.13, 0.09, 0.07]
    let reach = 0
    sizes.forEach((size, i) => {
      const r = size * s * roll(0.92, 1.12), a = heading + [0, 0.5, 2.7, -0.7, 3.6][i] + roll(-0.25, 0.25), d = i === 0 ? 0 : i === 1 ? sizes[0] * s * 1.02 + r * 0.55 : sizes[0] * s * roll(1.15, 1.5) + r
      const px = root.x + Math.cos(a) * d, py = root.y + Math.sin(a) * d, high = r * (i ? roll(0.62, 0.78) : roll(0.72, 0.85))
      reach = Math.max(reach, d)
      // Bedded in the turf, not lying on it.
      const color = new THREE.Color('#b4ada0').multiplyScalar(tone * roll(0.9, 1.08))
      this.put('boulders', vec(px, py, ground(px, py) + high * 0.34), vec(roll(-0.16, 0.16), roll(-0.16, 0.16), 1), roll(0, 6.283), vec(r * roll(1, 1.22), r * roll(0.8, 0.95), high), color)
    })
  }

  build(): void {
    const matt = writeHeight(createLeafMaterial('matt leaves', 0.8, 0.07)), thin = writeHeight(createLeafMaterial('thin leaves', 0.6, 0.16)), solid = writeHeight(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, vertexColors: true, envMapIntensity: 0.5 }))
    const stone = createStoneMaterial(0.55), light = writeHeight(new THREE.MeshBasicMaterial({ color: 0xffffff }))
    this.disposables.push(matt, thin, solid, stone, light)
    const kinds: Record<string, [() => THREE.BufferGeometry, THREE.Material]> = {
      'foliage-cushions': [cushionGeometry, solid],
      'pine-needles': [() => needleGeometry(11, 0.95, 0.06), matt],
      sprays: [() => needleGeometry(9, 0.5, 0.085), matt],
      'maple-leaves': [mapleGeometry, thin],
      leaves: [() => leafGeometry(0.13), thin],
      'fern-leaflets': [() => leafGeometry(0.16, 3, 0.1), thin],
      blades: [bladeGeometry, thin],
      blossoms: [blossomGeometry, thin],
      boulders: [() => boulderGeometry(), stone],
      'stone-lanterns': [lanternGeometry, stone],
      'lantern-light': [() => new THREE.CylinderGeometry(0.098, 0.098, 0.11, 6).rotateX(Math.PI / 2), light],
    }
    for (const [name, { matrices, colors, crowns }] of this.batches) {
      const [shape, material] = kinds[name], geometry = shape(), count = matrices.length / 16
      geometry.setAttribute('aCrown', new THREE.InstancedBufferAttribute(new Float32Array(crowns), 3))
      const mesh = new THREE.InstancedMesh(geometry, material, count)
      mesh.instanceMatrix.array.set(matrices)
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(colors), 3)
      mesh.name = name; mesh.castShadow = name !== 'lantern-light'; mesh.receiveShadow = name !== 'lantern-light'
      mesh.computeBoundingSphere()
      this.group.add(mesh)
      this.disposables.push(geometry, mesh)
    }
    if (this.wood.index.length) {
      const geometry = new THREE.BufferGeometry()
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.wood.positions, 3))
      geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.wood.normals, 3))
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.wood.colors, 3))
      geometry.setIndex(this.wood.index)
      const mesh = new THREE.Mesh(geometry, solid)
      mesh.name = 'woody-stems'; mesh.castShadow = true; mesh.receiveShadow = true
      this.group.add(mesh)
      this.disposables.push(geometry)
    }
    this.batches.clear()
    if (this.tufts.size) {
      const soft = createTuftMaterial()
      this.disposables.push(soft)
      for (const [key, { kind, variant, list }] of this.tufts) {
        const geometry = tuftGeometry(kind, variant), mesh = new THREE.InstancedMesh(geometry, soft, list.length)
        list.forEach(({ matrix, color }, i) => { mesh.setMatrixAt(i, matrix); mesh.setColorAt(i, color) })
        mesh.name = `tuft-${key}`; mesh.castShadow = true; mesh.receiveShadow = true
        mesh.computeBoundingSphere()
        this.group.add(mesh)
        this.disposables.push(geometry, mesh)
      }
      this.tufts.clear()
    }
  }

  dispose(): void {
    for (const item of this.disposables) item.dispose()
    this.group.clear()
  }
}
