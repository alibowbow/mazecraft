import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { writeHeight } from './materials'

/** Joinery shared by the garden's machines: boards, posts, beams, and the timber they are cut from. */

export function merged(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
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
export function grained(geometry: THREE.BufferGeometry, seed: number, frame: (x: number, y: number, z: number) => [number, number, number]): THREE.BufferGeometry {
  const position = geometry.getAttribute('position'), grain = new Float32Array(position.count * 4)
  for (let i = 0; i < position.count; i++) grain.set([...frame(position.getX(i), position.getY(i), position.getZ(i)), seed], i * 4)
  geometry.setAttribute('aGrain', new THREE.BufferAttribute(grain, 4))
  return geometry
}

/** A sawn board with its edges eased; the grain runs along its longest side. */
export function board(sx: number, sy: number, sz: number, seed: number): THREE.BufferGeometry {
  const geometry = new RoundedBoxGeometry(sx, sy, sz, 1, Math.min(sx, sy, sz) * 0.24)
  return grained(geometry, seed, sx >= sy && sx >= sz ? (x, y, z) => [x, y, z] : sy >= sz ? (x, y, z) => [y, z, x] : (x, y, z) => [z, x, y])
}

/**
 * Timber: growth rings cut through by the board's faces, long fibres and open
 * pores along the grain, each board a shade of its own. Everything is
 * band-limited, so a distant wheel is just quietly uneven.
 */
export function createWoodMaterial(light: string, dark: string, rings: number, options: THREE.MeshPhysicalMaterialParameters): THREE.MeshPhysicalMaterial {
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
  return writeHeight(material)
}

/** A post from the bed up to an axle, in the plan frame of a device. */
export function post(x: number, y: number, bottom: number, top: number, size = 0.07): THREE.BufferGeometry {
  const geometry = new RoundedBoxGeometry(size, size, Math.max(0.02, top - bottom), 2, Math.min(size, Math.max(0.02, top - bottom)) * 0.2)
  geometry.translate(x, y, (bottom + top) / 2)
  return geometry
}

/** A beam between two points (for frames and legs). */
export function strut(a: THREE.Vector3, b: THREE.Vector3, size: number): THREE.BufferGeometry {
  const geometry = new RoundedBoxGeometry(size, a.distanceTo(b), size, 2, size * 0.22)
  geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize()))
  geometry.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2)
  return geometry
}
