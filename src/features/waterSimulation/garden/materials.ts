import * as THREE from 'three'
import type { GardenField } from './flowField'
import { createFoamTexture, createRippleNormals } from './environment'
import type { ShoreField } from './shore'
import { MAX_LIPS, WATER_TUCK } from './surfaceMesh'

export const MAX_IMPACTS = 24

/** Uniform objects shared (by reference) by every garden material. */
export function createGardenUniforms(field: GardenField, shore: ShoreField) {
  const texture = new THREE.DataTexture(field.data, field.width, field.height, THREE.RGBAFormat)
  texture.minFilter = texture.magFilter = THREE.LinearFilter
  texture.needsUpdate = true
  texture.name = 'garden-plan-field'
  return {
    uGardenField: { value: texture },
    uGardenBounds: { value: new THREE.Vector4(...field.bounds) },
    uGardenTime: { value: 0 },
    uGardenStyle: { value: 1 },
    /** Exact shorelines on the field's texels: wall distance, waterline, spout entry, vessel + 1 (see shore.ts). */
    uShore: { value: shoreTexture(shore) },
    /** Where falls land: x, y, spread (m), strength (0–1). */
    uImpacts: { value: Array.from({ length: MAX_IMPACTS }, () => new THREE.Vector4()) },
    /** Half the width of each landing line (vector x, y) and its water level. */
    uImpactLines: { value: Array.from({ length: MAX_IMPACTS }, () => new THREE.Vector4(0, 0, -10, 0)) },
    uImpactCount: { value: 0 },
    /** Water leaving each spout (see waterLips): surface height, depth, speed, presence (0–1). */
    uLips: { value: Array.from({ length: MAX_LIPS }, () => new THREE.Vector4()) },
    /** Drain vortex: x, y, water level, strength (0–1). */
    uDrain: { value: new THREE.Vector4(0, 0, -10, 0) },
    uWallScale: { value: 1 },
    uRipplesA: { value: createRippleNormals(17, 256, 14, 4.6) },
    uRipplesB: { value: createRippleNormals(63, 256, 18, 3.4) },
    /** Foam lace, falling strands, bubbles and soft clouds (see environment.ts). */
    uFoam: { value: createFoamTexture() },
    uCaustics: { value: 1 },
    uSunDirection: { value: new THREE.Vector3(-0.5, 0.35, 0.8).normalize() },
    /** The simulated water: RGBA = surface, depth, velocity x, y (see physics/surface.ts). */
    uSurface: { value: placeholderSurface() },
    uSurfaceBounds: { value: new THREE.Vector3(0, 0, 1) },
    /** Owning vessel + 1 per simulation texel (0: none). */
    uOwner: { value: new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType) },
  }
}

function shoreTexture(shore: ShoreField): THREE.DataTexture {
  const data = new Uint16Array(shore.data.length)
  for (let i = 0; i < data.length; i++) data[i] = THREE.DataUtils.toHalfFloat(shore.data[i])
  const texture = new THREE.DataTexture(data, shore.width, shore.height, THREE.RGBAFormat, THREE.HalfFloatType)
  texture.minFilter = texture.magFilter = THREE.LinearFilter
  texture.needsUpdate = true
  texture.name = 'garden-shorelines'
  return texture
}

function placeholderSurface(): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint16Array([THREE.DataUtils.toHalfFloat(-100), 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType)
  texture.needsUpdate = true
  return texture
}

/**
 * Bilinear sample of the simulated water that ignores texels without water
 * (no surface to blend with): x = surface height, y = depth, zw = velocity.
 * Returns x = -100 where there is no water nearby.
 */
export const SURFACE_GLSL = /* glsl */ `
  uniform sampler2D uSurface;
  uniform vec3 uSurfaceBounds;
  vec4 gardenSurface(vec2 p) {
    vec2 st = (p - uSurfaceBounds.xy) / uSurfaceBounds.z - 0.5;
    vec2 base = floor(st), f = st - base;
    ivec2 size = textureSize(uSurface, 0), i0 = ivec2(base);
    vec4 acc = vec4(0.0);
    float total = 0.0;
    for (int k = 0; k < 4; k++) {
      ivec2 o = ivec2(k & 1, k >> 1);
      vec4 s = texelFetch(uSurface, clamp(i0 + o, ivec2(0), size - 1), 0);
      float w = (o.x == 1 ? f.x : 1.0 - f.x) * (o.y == 1 ? f.y : 1.0 - f.y);
      if (s.x > -50.0) { acc += s * w; total += w; }
    }
    return total > 1e-4 ? acc / total : vec4(-100.0, 0.0, 0.0, 0.0);
  }
`

/**
 * Smooth reconstruction of the simulated water for vertex shaders: a cubic
 * B-spline over a vessel's own texels, so cells never show. Dry texels count
 * as no depth, which brings a spreading front down to nothing instead of
 * ending it in a step.
 */
const SMOOTH_SURFACE_GLSL = /* glsl */ `
  uniform sampler2D uSurface;
  uniform vec3 uSurfaceBounds;
  uniform sampler2D uOwner;
  uniform sampler2D uShore;
  uniform vec4 uGardenBounds;
  vec4 splineWeights(float f) {
    float g = 1.0 - f;
    return vec4(g * g * g, 3.0 * f * f * f - 6.0 * f * f + 4.0, 3.0 * g * g * g - 6.0 * g * g + 4.0, f * f * f) / 6.0;
  }
  vec4 splineSlopes(float f) {
    float g = 1.0 - f;
    return vec4(-g * g, 3.0 * f * f - 4.0 * f, -3.0 * g * g + 4.0 * g, f * f) * 0.5;
  }
  /** Depth, velocity and convergence (1/s); slope is the water surface's gradient. */
  vec4 smoothWater(vec2 p, float vessel, out vec2 slope) {
    vec2 st = (p - uSurfaceBounds.xy) / uSurfaceBounds.z - 0.5;
    vec2 base = floor(st), f = st - base;
    vec4 wx = splineWeights(f.x), wy = splineWeights(f.y), sx = splineSlopes(f.x), sy = splineSlopes(f.y);
    ivec2 size = textureSize(uSurface, 0), i0 = ivec2(base) - 1;
    float own = 0.0, wet = 0.0, depth = 0.0, level = 0.0, squeeze = 0.0;
    vec2 flow = vec2(0.0), dWet = vec2(0.0), dLevel = vec2(0.0);
    for (int k = 0; k < 16; k++) {
      ivec2 o = ivec2(k & 3, k >> 2), c = i0 + o;
      if (any(lessThan(c, ivec2(0))) || any(greaterThanEqual(c, size))) continue;
      if (abs(texelFetch(uOwner, c, 0).r * 255.0 - vessel) > 0.5) continue;
      float w = wx[o.x] * wy[o.y];
      own += w;
      vec4 s = texelFetch(uSurface, c, 0);
      if (s.y <= 0.0) continue;
      vec2 d = vec2(sx[o.x] * wy[o.y], wx[o.x] * sy[o.y]);
      wet += w; depth += w * s.y; level += w * s.x; flow += w * s.zw;
      dWet += d; dLevel += d * s.x;
      squeeze -= dot(d, s.zw);
    }
    slope = vec2(0.0);
    if (wet < 1e-3) return vec4(0.0);
    slope = (dLevel - level / wet * dWet) / wet / uSurfaceBounds.z;
    float still = smoothstep(0.75, 1.0, wet);
    return vec4(depth / max(own, 1e-3), flow / wet, squeeze / uSurfaceBounds.z * still);
  }
  vec4 shoreAt(vec2 p) { return texture2D(uShore, (p - uGardenBounds.xy) / uGardenBounds.zw); }
`

export type GardenUniforms = ReturnType<typeof createGardenUniforms>

export const GARDEN_COMMON_GLSL = /* glsl */ `
  uniform sampler2D uGardenField;
  uniform vec4 uGardenBounds;
  uniform float uGardenTime;
  uniform float uGardenStyle;
  uniform float uCaustics;
  uniform sampler2D uShore;
  vec2 gardenUv(vec2 p) { return (p - uGardenBounds.xy) / uGardenBounds.zw; }
  vec4 gardenField(vec2 p) { return texture2D(uGardenField, gardenUv(p)); }
  ${SURFACE_GLSL}
  float gardenHash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
  float gardenHash3(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }
  float gardenNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(gardenHash(i), gardenHash(i + vec2(1.0, 0.0)), u.x),
      mix(gardenHash(i + vec2(0.0, 1.0)), gardenHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  /** Smooth 3D value noise with its exact gradient: x = value (0–1), yzw = d/dp. */
  vec4 gardenSwell(vec3 p) {
    vec3 i = floor(p), f = fract(p);
    vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0), du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
    float a = gardenHash3(i), b = gardenHash3(i + vec3(1.0, 0.0, 0.0)), c = gardenHash3(i + vec3(0.0, 1.0, 0.0)), d = gardenHash3(i + vec3(1.0, 1.0, 0.0));
    float e = gardenHash3(i + vec3(0.0, 0.0, 1.0)), g = gardenHash3(i + vec3(1.0, 0.0, 1.0)), h = gardenHash3(i + vec3(0.0, 1.0, 1.0)), k = gardenHash3(i + 1.0);
    float kx = b - a, ky = c - a, kz = e - a, kxy = a - b - c + d, kyz = a - c - e + h, kzx = a - b - e + g, kxyz = -a + b + c - d + e - g - h + k;
    return vec4(a + kx * u.x + ky * u.y + kz * u.z + kxy * u.x * u.y + kyz * u.y * u.z + kzx * u.z * u.x + kxyz * u.x * u.y * u.z,
      du * vec3(kx + kxy * u.y + kzx * u.z + kxyz * u.y * u.z, ky + kyz * u.z + kxy * u.x + kxyz * u.z * u.x, kz + kzx * u.x + kyz * u.y + kxyz * u.x * u.y));
  }
  /**
   * Share of a pixel covered by lines of half width j at every integer, for a
   * pixel w wide centred on x: the exact box filter, so joints settle to their
   * mean shade with distance and can never alias.
   */
  vec2 gardenJoint(vec2 x, vec2 w, vec2 j) {
    w = max(w, vec2(1e-4));
    vec2 a = x - 0.5 * w, b = x + 0.5 * w, fa = fract(a), fb = fract(b);
    vec2 ia = 2.0 * j * floor(a) + min(fa, j) + max(fa - (1.0 - j), 0.0);
    vec2 ib = 2.0 * j * floor(b) + min(fb, j) + max(fb - (1.0 - j), 0.0);
    return clamp((ib - ia) / w, 0.0, 1.0);
  }
  // Refracted-sunlight network: the classic tileable iterated-domain caustic
  // (period 2π in p). Band-limited by the pixel footprint so distant beds
  // settle to their mean brightness instead of shimmering.
  float gardenCaustic(vec2 world, float t) {
    vec2 p = mod(world * 5.4, 6.28318) - 250.0;
    vec2 i = p;
    float c = 1.0;
    for (int n = 0; n < 5; n++) {
      float tt = t * (1.0 - (3.5 / float(n + 1)));
      i = p + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
      c += 1.0 / length(vec2(p.x / (sin(i.x + tt) / 0.005), p.y / (cos(i.y + tt) / 0.005)));
    }
    c /= 5.0;
    c = 1.17 - pow(c, 1.4);
    return clamp(pow(abs(c), 7.0), 0.0, 1.6);
  }
  /** Sunlight focused on a bed under \`depth\` of water, as a gain around 1. */
  float gardenCausticAt(vec2 world, float depth) {
    float fade = 1.0 - smoothstep(0.35, 1.1, length(fwidth(world * 5.4)));
    float c = fade > 0.0 ? gardenCaustic(world + vec2(0.0, depth * 0.6), uGardenTime * 0.4 + 23.0) : 0.0;
    // The network is brightest a hand's breadth down and washes out below.
    float focus = smoothstep(0.008, 0.09, depth) * exp(-depth * 1.1);
    return 1.0 + (mix(0.16, c, fade) - 0.16) * focus * 1.5 * uCaustics;
  }
`

function inject(shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> }, uniforms: GardenUniforms) {
  Object.assign(shader.uniforms, uniforms)
  shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\nvarying vec3 vGardenWorld;`)
    .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\nvGardenWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;`)
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec3 vGardenWorld;\n${GARDEN_COMMON_GLSL}`)
}

/**
 * Specular anti-aliasing: where the normal turns faster than a pixel (rounded
 * crowns, tile edges far away, distant ripples) widen the highlight instead
 * of letting it break into a stair-stepped line of sparkles.
 */
const SPECULAR_AA_GLSL = /* glsl */ `#include <lights_physical_fragment>
  {
    vec3 gardenDx = dFdx(normal), gardenDy = dFdy(normal);
    float gardenKernel = min(0.5 * (dot(gardenDx, gardenDx) + dot(gardenDy, gardenDy)), 0.14);
    material.roughness = min(1.0, sqrt(material.roughness * material.roughness + gardenKernel));
    #ifdef USE_CLEARCOAT
      material.clearcoatRoughness = min(1.0, sqrt(material.clearcoatRoughness * material.clearcoatRoughness + gardenKernel));
      // The coat takes its full Fresnel share from the body right at a
      // silhouette but its filtered lobe gives little back: a black outline.
      material.clearcoat *= smoothstep(0.0, 0.35, dot(normal, isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vViewPosition)));
    #endif
  }`

/**
 * Off screen, where nobody reads it, alpha carries the height of what was
 * drawn: water looking for its bed there can tell a wall standing in front.
 */
const OPAQUE_HEIGHT_GLSL = /* glsl */ `#include <opaque_fragment>
  #ifndef TONE_MAPPING
    gl_FragColor.a = clamp(1.0 - vGardenWorld.z * 0.1, 0.0, 1.0);
  #endif`

/** Colours of the glaze beyond its body: the waterline mosaic and the tint it takes where it pools. */
export interface GlazeUniforms {
  uAccent: THREE.IUniform<THREE.Color>
  uAccentDeep: THREE.IUniform<THREE.Color>
  uAccentLight: THREE.IUniform<THREE.Color>
  uGlazePool: THREE.IUniform<THREE.Color>
}

export function createGlazeUniforms(): GlazeUniforms {
  return {
    uAccent: { value: new THREE.Color('#2458a6') }, uAccentDeep: { value: new THREE.Color('#173a78') },
    uAccentLight: { value: new THREE.Color('#7fa8d6') }, uGlazePool: { value: new THREE.Color('#dfeaec') },
  }
}

/**
 * The one ornament: a course of small glazed mosaic at the waterline, on
 * faces that hold water. Each tile keeps its own shade of the accent and sits
 * a hair out of true; joints are box-filtered, so they fade with distance.
 */
const MOSAIC_GLSL = /* glsl */ `
  float mosaic = 0.0;
  vec2 mosaicSlope = vec2(0.0);
  vec3 mosaicAxis = vec3(0.0);
  {
    // The face's heading, snapped to eighths of a turn: courses run straight
    // along straight walls and take a cut tile at each step round a bend.
    float turn = floor(atan(stoneNormal.y, stoneNormal.x) / 0.7853982 + 0.5) * 0.7853982;
    mosaicAxis = vec3(-sin(turn), cos(turn), 0.0);
    ivec2 shoreSize = textureSize(uShore, 0);
    vec2 shoreUv = gardenUv(vGardenWorld.xy + stoneNormal.xy * 0.06);
    float line = texelFetch(uShore, clamp(ivec2(shoreUv * vec2(shoreSize)), ivec2(0), shoreSize - 1), 0).g;
    const float TILE = 0.031;
    const float COURSES = 5.0;
    vec2 tileUv = vec2(dot(vGardenWorld, mosaicAxis), vGardenWorld.z - line + 0.085) / TILE;
    vec2 footprint = (abs(vec2(dot(dFdx(vGardenWorld), mosaicAxis), dFdx(vGardenWorld.z))) + abs(vec2(dot(dFdy(vGardenWorld), mosaicAxis), dFdy(vGardenWorld.z)))) / TILE;
    float upright = 1.0 - smoothstep(0.12, 0.3, abs(stoneNormal.z));
    vec2 band = clamp((vec2(tileUv.y, COURSES - tileUv.y)) / max(footprint.y, 1e-3) + 0.5, 0.0, 1.0);
    mosaic = line > -50.0 ? band.x * band.y * upright : 0.0;
    if (mosaic > 0.0) {
      vec2 cell = floor(tileUv), f = fract(tileUv);
      float shade = gardenHash(cell + turn * 7.0 + 11.0), pick = gardenHash(cell * 1.7 + turn * 3.0 + 5.0);
      vec3 tile = mix(uAccentDeep, uAccent, smoothstep(0.0, 0.55, shade));
      tile = mix(tile, uAccentLight, smoothstep(0.8, 0.86, pick) * (0.5 + 0.5 * shade));
      vec3 mean = mix(mix(uAccentDeep, uAccent, 0.72), uAccentLight, 0.13);
      // Single tiles dissolve into the course before they are smaller than a pixel.
      float far = smoothstep(0.45, 1.1, max(footprint.x, footprint.y));
      tile = mix(tile, mean, far);
      vec2 joint = gardenJoint(tileUv, footprint, vec2(0.045));
      float grout = joint.x + joint.y - joint.x * joint.y;
      tile = mix(tile, diffuseColor.rgb * 0.86, grout);
      diffuseColor.rgb = mix(diffuseColor.rgb, tile, mosaic);
      vec2 rim = min(f, 1.0 - f);
      vec2 pillow = (1.0 - smoothstep(0.05, 0.24, rim)) * sign(f - 0.5) * 0.3;
      mosaicSlope = (pillow + (vec2(shade, pick) - 0.5) * 0.1) * (1.0 - far) * mosaic;
    }
  }
`

/**
 * Glazed ceramic. The body is one clean colour under a deep clear glaze that
 * was poured by hand: it undulates by a hair, thins over the crowns and pools
 * in the hollows. Cavity shading comes from the shoreline field, so corners
 * and submerged faces read as one cast object sitting in real light.
 */
export function createCeramicMaterial(uniforms: GardenUniforms, kind: 'wall' | 'bed' | 'trim', glaze: GlazeUniforms = createGlazeUniforms()): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xf2ece2, roughness: kind === 'bed' ? 0.3 : 0.18, metalness: 0,
    clearcoat: 1, clearcoatRoughness: kind === 'bed' ? 0.06 : 0.02,
    ior: 1.5, envMapIntensity: 1, sheen: 0, sheenRoughness: 0.6, sheenColor: new THREE.Color(0xfff1dc),
  })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, glaze)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGardenNormal;')
      .replace('#include <defaultnormal_vertex>', '#include <defaultnormal_vertex>\nvGardenNormal = normalize(mat3(modelMatrix) * objectNormal);')
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
      varying vec3 vGardenNormal;
      uniform vec3 uAccent;
      uniform vec3 uAccentDeep;
      uniform vec3 uAccentLight;
      uniform vec3 uGlazePool;`)
    if (kind === 'bed') {
      // The bed shares the water sheet's lattice: the depth above it and the
      // distance to the walls come down per vertex.
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\nattribute float aVessel;\nvarying vec4 vBed;\n${SMOOTH_SURFACE_GLSL}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vec2 bedSlope;
          vec4 bedWater = smoothWater(position.xy, aVessel, bedSlope);
          vec4 bedShore = shoreAt(position.xy);
          vBed = vec4(bedWater.x, bedShore.x, bedShore.z, 0.0);`)
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec4 vBed;')
        .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (min(vBed.y, vBed.z) < -0.06) discard;')
    }
    if (kind === 'wall') {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aFloor;\nuniform float uWallScale;')
        .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
          if (position.z > aFloor + 0.001) objectNormal.z /= uWallScale;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          if (position.z > aFloor) transformed.z = aFloor + (position.z - aFloor) * uWallScale;`)
    }
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec3 stoneNormal = normalize(vGardenNormal);
        ${kind === 'bed' ? /* glsl */ `
          // Pool floor: small pale mosaic, every tile a slightly different tint.
          vec2 tileUv = vGardenWorld.xy / 0.047, footprint = fwidth(tileUv);
          vec2 cell = floor(tileUv);
          float shade = gardenHash(cell), pick = gardenHash(cell + 41.0);
          float far = smoothstep(0.5, 1.2, max(footprint.x, footprint.y));
          vec3 tile = mix(vec3(0.9, 0.97, 0.985), vec3(1.02, 1.0, 0.975), shade);
          tile = mix(tile, vec3(0.74, 0.9, 0.93), smoothstep(0.86, 0.9, pick) * 0.8);
          tile = mix(tile, vec3(0.945, 0.977, 0.973), far);
          vec2 joint = gardenJoint(tileUv, footprint, vec2(0.04));
          diffuseColor.rgb *= tile * (1.0 - 0.13 * (joint.x + joint.y - joint.x * joint.y));
          vec3 swellSlope = vec3(0.0);
        ` : /* glsl */ `
          // A poured glaze: broad swells and a finer ripple, a few thousandths
          // of slope each, seen only in how reflections bend.
          vec4 swell = gardenSwell(vGardenWorld * 2.6), dimple = gardenSwell(vGardenWorld * 9.0 + 7.3);
          float glazeFine = 1.0 - smoothstep(0.2, 0.7, length(fwidth(vGardenWorld)) * 9.0);
          vec3 swellSlope = swell.yzw * 0.012 + dimple.yzw * 0.005 * glazeFine;
          // Thick where it ran together, thin where it drew off the crowns.
          float crown = smoothstep(0.1, 0.45, stoneNormal.z) * (1.0 - smoothstep(0.75, 0.97, stoneNormal.z));
          float pooled = clamp(0.32 + (swell.x - 0.5) * 0.4 + (dimple.x - 0.5) * 0.16 - crown * 0.32, 0.0, 1.0);
          diffuseColor.rgb *= mix(vec3(1.0), uGlazePool, pooled);
          ${kind === 'wall' ? MOSAIC_GLSL : ''}
        `}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          vec3 bend = swellSlope;
          ${kind === 'wall' ? 'bend = mix(bend, mosaicAxis * mosaicSlope.x + vec3(0.0, 0.0, mosaicSlope.y), mosaic);' : ''}
          normal = normalize(normal - mat3(viewMatrix) * (bend - stoneNormal * dot(bend, stoneNormal)));
        }`)
      .replace('#include <clearcoat_normal_fragment_begin>', `#include <clearcoat_normal_fragment_begin>
        #ifdef USE_CLEARCOAT
          clearcoatNormal = normal;
        #endif`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>
        {
          // Glaze that looks down mirrors the basin beside it, not the distant
          // ground: bright, and of its own colour.
          float down = inverseTransformDirection(reflect(-geometryViewDir, geometryNormal), viewMatrix).z;
          vec3 beside = iblIrradiance * RECIPROCAL_PI;
          #if NUM_DIR_LIGHTS > 0
            beside += directionalLights[0].color * 0.13;
          #endif
          beside *= diffuseColor.rgb;
          float basin = 1.0 - smoothstep(-0.2, 0.2, down);
          radiance = mix(radiance, beside, basin);
          #ifdef USE_CLEARCOAT
            clearcoatRadiance = mix(clearcoatRadiance, beside, basin);
          #endif
        }`)
      .replace('#include <opaque_fragment>', OPAQUE_HEIGHT_GLSL)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        ${kind === 'bed' ? /* glsl */ `
          float gardenAo = mix(0.62, 1.0, smoothstep(-0.02, 0.24, vBed.y));
          float gardenLight = gardenCausticAt(vGardenWorld.xy, vBed.x);
        ` : /* glsl */ `
          vec2 gardenProbe = vGardenWorld.xy + stoneNormal.xy * 0.07;
          float gardenAo = 1.0, gardenLight = 1.0;
          vec4 gardenEdge = texture2D(uShore, gardenUv(gardenProbe));
          if (gardenEdge.x > 0.0 && gardenEdge.x < 0.49 && stoneNormal.z < 0.6 && gardenEdge.a > 0.5) {
            vec4 gardenWater = gardenSurface(gardenProbe);
            if (gardenWater.y > 0.002) {
              // Faces rising from a basin: shaded by it near its floor, and lit
              // from below by sunlight thrown up off the water.
              float above = vGardenWorld.z - gardenWater.x;
              gardenAo = mix(0.72, 1.0, smoothstep(-0.12, 0.3, above));
              float thrown = gardenCausticAt(vec2(dot(vGardenWorld.xy, vec2(0.8, 0.6)), vGardenWorld.z * 1.4), 0.09);
              gardenLight = above < 0.0 ? gardenCausticAt(vGardenWorld.xy + vec2(vGardenWorld.z * 0.8), -above)
                : 1.0 + (thrown - 1.0) * 0.28 * exp(-above * 5.0);
            }
          }
        `}
        reflectedLight.directDiffuse *= mix(1.0, gardenAo, 0.35) * gardenLight;
        reflectedLight.indirectDiffuse *= gardenAo;
        reflectedLight.indirectSpecular *= mix(1.0, gardenAo, 0.7);
      `)
  }
  material.customProgramCacheKey = () => `garden-ceramic-${kind}-v16`
  return material
}

export function createWallDepthMaterial(uniforms: GardenUniforms): THREE.MeshDepthMaterial {
  const material = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })
  material.onBeforeCompile = shader => {
    shader.uniforms.uWallScale = uniforms.uWallScale
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aFloor;\nuniform float uWallScale;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        if (position.z > aFloor) transformed.z = aFloor + (position.z - aFloor) * uWallScale;`)
  }
  material.customProgramCacheKey = () => 'garden-wall-depth-v1'
  return material
}

/**
 * Body of clear water, shared by the pools, spouts and chutes. The surface
 * bends the view, so the bed is seen through screen-space refraction; what
 * light is left after its way down and back follows Beer–Lambert, and a
 * little is scattered up on the way, which turns deep water teal instead of
 * black. A film thinner than a few millimetres vanishes into its bed.
 *
 * Expects per fragment: waterDepth, waterFlow (m/s), waterShore (distance to
 * the nearest bank), waterChurn (0–1, how broken the flow is).
 */
const WATER_COLOR_GLSL = /* glsl */ `
  float waterSpeed = length(waterFlow), waterLight = 1.0;
  float waterFilm = smoothstep(0.0012, 0.012, waterDepth);
  // Patterns ride the current: two phases advect and reset in turn, so they
  // travel at the water's own speed without ever stretching far.
  const float CYCLE = 1.1;
  float phaseA = fract(uGardenTime / CYCLE), phaseB = fract(uGardenTime / CYCLE + 0.5);
  float phaseMix = abs(phaseA - 0.5) * 2.0;
  vec2 riderA = vGardenWorld.xy - waterFlow * (phaseA - 0.5) * CYCLE;
  vec2 riderB = vGardenWorld.xy - waterFlow * (phaseB - 0.5) * CYCLE + vec2(0.37, 0.19);
  vec2 currentSlope = mix(texture2D(uRipplesA, riderA * 1.25).xy, texture2D(uRipplesA, riderB * 1.25).xy, phaseMix) * 2.0 - 1.0;
  vec2 breezeSlope = texture2D(uRipplesB, vGardenWorld.xy * 0.85 + vec2(0.019, 0.012) * uGardenTime).xy
    + texture2D(uRipplesB, mat2(0.8, 0.6, -0.6, 0.8) * vGardenWorld.xy * 2.1 - vec2(0.023, 0.034) * uGardenTime).xy - 1.0;
  float calm = 0.4 + 0.6 * uGardenStyle;
  vec2 waterSlope = (currentSlope * (0.035 + 0.13 * smoothstep(0.05, 0.9, waterSpeed) + 0.12 * waterChurn) + breezeSlope * 0.045) * calm
    * mix(0.35, 1.0, smoothstep(0.0, 0.05, waterDepth));
  // Foam is lace: churn decides how much of the pattern's web shows.
  vec4 foamA = texture2D(uFoam, riderA * 2.7), foamB = texture2D(uFoam, riderB * 2.7);
  vec2 foamLace = mix(foamA.ra, foamB.ra, phaseMix);
  float bubbles = mix(texture2D(uFoam, riderA * 7.3 + 0.4).b, texture2D(uFoam, riderB * 7.3 + 0.4).b, phaseMix);
  // Falling water never lands evenly: patches of the foam come and go.
  float waterFoam = clamp(waterFoamBase * (0.42 + 1.1 * texture2D(uFoam, riderA * 0.9 + vec2(0.0, uGardenTime * 0.11)).a), 0.0, 1.0);
  // Thin foam is a web; thick foam closes into a soft, bubbly white.
  float froth = mix(foamLace.x * 0.8 + bubbles * 0.25, foamLace.y * 0.55 + bubbles * 0.45 + 0.12, smoothstep(0.45, 1.0, waterFoam));
  waterFoam = smoothstep(1.0 - waterFoam, 1.45 - waterFoam * 0.75, froth) * smoothstep(0.02, 0.2, waterFoam) * waterFilm;
  waterSlope *= min(1.0, 0.2 / max(length(waterSlope), 1e-4));
  diffuseColor.rgb = vec3(0.94, 0.965, 0.97);
`

const WATER_TRANSMISSION_GLSL = /* glsl */ `
  #ifdef USE_TRANSMISSION
    material.transmission = transmission;
    material.transmissionAlpha = 1.0;
    {
      vec3 waterNormal = inverseTransformDirection(normal, viewMatrix);
      vec3 waterView = isOrthographic ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]) : normalize(cameraPosition - vGardenWorld);
      vec3 ray = refract(-waterView, waterNormal, 1.0 / 1.333);
      float down = max(-ray.z, 0.45);
      // Where the bent ray meets the bed, kept off the walls beside it.
      float reach = min(waterDepth, max(waterShore, 0.0) * 0.8 + 0.004);
      vec4 seen = projectionMatrix * viewMatrix * vec4(vGardenWorld + ray / down * reach, 1.0);
      vec4 straight = projectionMatrix * viewMatrix * vec4(vGardenWorld, 1.0);
      vec2 above = straight.xy / straight.w * 0.5 + 0.5, bent = seen.xy / seen.w * 0.5 + 0.5 - above;
      // Nothing is drawn beyond the picture: the ray straightens towards its edge.
      vec2 room = min(above, 1.0 - above) / max(abs(bent), vec2(1e-5));
      bent *= clamp(min(room.x, room.y) * 0.5, 0.0, 1.0);
      // A wall that stands in front hides the bed behind it. Close to its outline
      // the ray straightens bit by bit, so the picture never tears or repeats it.
      #define waterBehind(k) ((1.0 - textureLod(transmissionSamplerMap, above + bent * (k), 0.0).a) * 10.0 - vGardenWorld.z)
      if (waterBehind(2.0) > 0.03) {
        float seenClear = 0.0, seenHidden = 2.0;
        for (int i = 0; i < 5; i++) {
          float middle = 0.5 * (seenClear + seenHidden);
          if (waterBehind(middle) > 0.03) seenHidden = middle; else seenClear = middle;
        }
        bent *= seenClear * 0.5;
      }
      vec4 bed4 = textureLod(transmissionSamplerMap, above + bent, waterChurn * 1.5);
      // Something thin above the water (a paddle, a spoke): look past it straight down.
      float blocked = smoothstep(0.015, 0.05, (1.0 - bed4.a) * 10.0 - vGardenWorld.z);
      if (blocked > 0.0) bed4 = mix(bed4, textureLod(transmissionSamplerMap, above, waterChurn * 1.5), blocked);
      vec3 bed = bed4.rgb;
      // Down from the sun and back up to the eye.
      float path = waterDepth * (1.0 / down + 1.25);
      vec3 absorbed = exp(log(max(attenuationColor, vec3(0.004))) * path / attenuationDistance);
      vec3 scatter = totalDiffuse * sqrt(attenuationColor) * 0.42 * (1.0 - exp(-path * 1.5 / attenuationDistance));
      float facing = clamp(dot(waterNormal, waterView), 0.0, 1.0);
      float fresnel = (0.02 + 0.98 * pow(1.0 - facing, 5.0)) * waterFilm;
      vec3 body = (bed * absorbed * waterLight + scatter) * (1.0 - fresnel);
      totalDiffuse = mix(body, max(totalDiffuse, body * 1.1), waterFoam);
      totalSpecular *= waterFilm * (1.0 - waterFoam * 0.8);
    }
  #endif
`

/** Foam and slopes from everything that falls into the water around a point. */
const IMPACT_GLSL = /* glsl */ `
  uniform vec4 uImpacts[${MAX_IMPACTS}];
  uniform vec4 uImpactLines[${MAX_IMPACTS}];
  uniform int uImpactCount;
  /** Offset from the nearest point of landing line i to p. */
  vec2 impactOffset(int i, vec2 p) {
    vec2 d = p - uImpacts[i].xy, line = uImpactLines[i].xy;
    float l2 = dot(line, line);
    return l2 > 1e-6 ? d - line * clamp(dot(d, line) / l2, -1.0, 1.0) : d;
  }
`

function applyWaterSurface(fragmentShader: string): string {
  return fragmentShader
    .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
      roughnessFactor = mix(roughnessFactor + waterChurn * 0.08, 0.62, waterFoam);`)
    .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
      normal = normalize(normal + mat3(viewMatrix) * vec3(-waterSlope, 0.0));`)
    .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
    .replace('#include <transmission_fragment>', WATER_TRANSMISSION_GLSL)
}

function waterMaterial(): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, metalness: 0, roughness: 0.045, transmission: 1, thickness: 1, ior: 1.333,
    attenuationColor: new THREE.Color(0x57d3dc), attenuationDistance: 0.75, specularIntensity: 1, envMapIntensity: 1,
  })
  // Only foam and glints take the sun directly: a few taps are plenty.
  const defines = (material as THREE.MeshPhysicalMaterial & { defines: Record<string, string> }).defines
  defines.GARDEN_SIMPLE_SHADOW = ''
  return material
}

/**
 * The pools and spouts: a sheet standing the simulated depth above the beds,
 * smoothly rebuilt from the solver's cells and cut to the exact shoreline.
 */
export function createWaterMaterial(uniforms: GardenUniforms): THREE.MeshPhysicalMaterial {
  const material = waterMaterial()
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        ${SMOOTH_SURFACE_GLSL}
        ${IMPACT_GLSL}
        uniform vec4 uLips[${MAX_LIPS}];
        uniform float uGardenTime;
        uniform float uGardenStyle;
        uniform vec4 uDrain;
        attribute float aVessel;
        attribute vec4 aRibbon;
        attribute vec4 aRoot;
        varying vec4 vWater;
        varying vec3 vBank;
        // Small gravity waves (ω² = g·k), some along the current, some across.
        float waterWave(vec2 p, vec2 dir, float k, float amplitude, float phase, inout vec2 grad) {
          float omega = sqrt(9.81 * k);
          float arg = dot(dir, p) * k - omega * uGardenTime + phase;
          grad += dir * (amplitude * k * cos(arg));
          return amplitude * sin(arg);
        }`)
      .replace('#include <beginnormal_vertex>', `
        bool onRibbon = aRibbon.w > 0.5;
        vec2 waterGrad;
        vec4 simulated = smoothWater(onRibbon ? aRoot.xy : position.xy, aVessel, waterGrad);
        float depth = simulated.x, squeeze = simulated.w;
        vec2 flow = simulated.yz;
        vec2 bank = vec2(1.0);
        if (onRibbon) {
          // Drawn down from the pool's level at the rim to critical depth at the lip.
          vec4 lip = uLips[int(aRibbon.w - 0.5)];
          float draw = smoothstep(0.0, 0.85, aRibbon.x);
          float bedZ = position.z, above = aVessel > 0.5 ? depth : lip.y;
          float rootZ = aVessel > 0.5 && depth > 0.0 ? max(texelFetch(uSurface, ivec2((aRoot.xy - uSurfaceBounds.xy) / uSurfaceBounds.z), 0).x, bedZ) : lip.x;
          depth = min(mix(above, lip.y, draw), above + lip.y) * smoothstep(0.0, 0.02, lip.w);
          flow = mix(flow, aRoot.zw * lip.z, max(draw, 0.35));
          squeeze *= 1.0 - draw;
          waterGrad = vec2(0.0);
          bank = vec2((1.0 - abs(aRibbon.y)) * aRibbon.z, 1.0);
        } else {
          vec4 shore = shoreAt(position.xy);
          bank = shore.xz;
        }
        float poolLevel = position.z + depth;
        float speed = length(flow);
        float offBank = smoothstep(0.0, 0.14, bank.x);
        float amplitude = (0.0012 + 0.005 * smoothstep(0.05, 0.8, speed)) * (0.4 + 0.6 * uGardenStyle) * offBank * smoothstep(0.01, 0.08, depth);
        vec2 along = speed > 1e-3 ? flow / speed : vec2(0.6, 0.8);
        vec2 waveGrad = vec2(0.0);
        float waveHeight = waterWave(position.xy, along, 14.0, amplitude, 0.0, waveGrad)
          + waterWave(position.xy, normalize(vec2(0.83, -0.56)), 19.0, amplitude * 0.5, 1.7, waveGrad)
          + waterWave(position.xy, normalize(vec2(-0.37, 0.93)), 27.0, amplitude * 0.3, 4.1, waveGrad)
          + waterWave(position.xy, normalize(vec2(-0.9, -0.44)), 9.0, amplitude * 0.6, 2.9, waveGrad);
        // Rings run out from every fall that lands in this water.
        for (int i = 0; i < ${MAX_IMPACTS}; i++) {
          if (i >= uImpactCount) break;
          if (abs(uImpactLines[i].z - poolLevel) > 0.06) continue;
          vec2 d = impactOffset(i, position.xy);
          float r = length(d) + 1e-4;
          float envelope = exp(-r * 2.6) * smoothstep(0.0, 0.06, r) * uImpacts[i].w * 0.0045 * offBank;
          float arg = r * 26.0 - uGardenTime * 11.0;
          waveHeight += sin(arg) * envelope;
          waveGrad += d / r * cos(arg) * 26.0 * envelope;
        }
        // A drain draws the surface down into a shallow vortex dimple.
        if (abs(uDrain.z - poolLevel) < 0.03 && uDrain.w > 0.0) {
          vec2 d = position.xy - uDrain.xy;
          float dimple = uDrain.w * 0.05 * exp(-dot(d, d) / 0.03);
          waveHeight -= dimple;
          waveGrad += d * (2.0 / 0.03) * dimple;
        }
        // Broken water: supercritical (Froude above 1) and thin, or squeezed together.
        float froude = speed / sqrt(9.81 * max(depth, 0.004));
        float churn = smoothstep(1.0, 2.2, froude) * smoothstep(0.25, 0.8, speed) * 0.75
          + smoothstep(1.2, 5.0, squeeze) * smoothstep(0.1, 0.5, speed) * 0.6;
        // The drop over a step, whose foot is white.
        churn += smoothstep(0.35, 1.1, length(waterGrad)) * smoothstep(0.1, 0.5, speed) * 0.45;
        vec3 objectNormal = normalize(vec3(-waveGrad - waterGrad * min(1.0, 1.2 / max(length(waterGrad), 1e-3)), 1.0));
        #ifdef USE_TANGENT
          vec3 objectTangent = vec3(1.0, 0.0, 0.0);
        #endif`)
      .replace('#include <begin_vertex>', `
        // Waves ride on the water, never deeper than it is.
        vec3 transformed = vec3(position.xy, poolLevel + waveHeight * smoothstep(0.0, 0.03, depth));
        vWater = vec4(depth, flow, clamp(churn, 0.0, 1.0));
        vBank = vec3(bank, 0.0);`)
    shader.fragmentShader = applyWaterSurface(shader.fragmentShader
      .replace('#include <common>', `#include <common>
        ${IMPACT_GLSL}
        uniform sampler2D uRipplesA;
        uniform sampler2D uRipplesB;
        uniform sampler2D uFoam;
        uniform vec4 uDrain;
        varying vec4 vWater;
        varying vec3 vBank;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float waterDepth = vWater.x, waterChurn = vWater.w, waterShore = vBank.x;
        vec2 waterFlow = vWater.yz;
        // Only where the simulation has water: its edge is the real front.
        // Under the walls it stops just short of coming out behind them.
        if (waterDepth < 0.0012 || vBank.x < -${WATER_TUCK.toFixed(3)} || vBank.y < 0.0) discard;
        float waterFoamBase = waterChurn * 0.62;
        vec2 ringSlope = vec2(0.0);
        for (int i = 0; i < ${MAX_IMPACTS}; i++) {
          if (i >= uImpactCount) break;
          if (abs(uImpactLines[i].z - vGardenWorld.z) > 0.07) continue;
          vec2 d = impactOffset(i, vGardenWorld.xy);
          float distance = length(d), r = distance / max(uImpacts[i].z, 0.03), strength = uImpacts[i].w;
          // White only where it lands, then a fringe that thins out quickly.
          float landing = exp(-r * r * 1.4) * strength;
          waterFoamBase = max(waterFoamBase, landing * 1.05 + exp(-r * 1.1) * strength * 0.34);
          waterChurn = max(waterChurn, landing);
          ringSlope += d / max(distance, 1e-3) * cos(distance * 58.0 - uGardenTime * 15.0) * exp(-distance * 4.2) * strength * 0.11;
        }
        // Spiral arms wind into the drain.
        if (abs(uDrain.z - vGardenWorld.z) < 0.08 && uDrain.w > 0.0) {
          vec2 d = vGardenWorld.xy - uDrain.xy;
          float r = length(d);
          float arms = sin(atan(d.y, d.x) * 3.0 + log(r + 0.02) * 9.0 + uGardenTime * 6.0);
          waterFoamBase += uDrain.w * smoothstep(0.35, 1.0, arms) * smoothstep(0.5, 0.15, r) * smoothstep(0.08, 0.16, r) * 0.5;
          ringSlope += d / max(r, 1e-3) * arms * 0.12 * uDrain.w * smoothstep(0.5, 0.1, r);
        }
        ${WATER_COLOR_GLSL}
        waterSlope += ringSlope;`))
  }
  material.customProgramCacheKey = () => 'garden-water-v13'
  return material
}

export interface CurtainUniforms {
  uStart: THREE.IUniform<THREE.Vector3>
  uDirection: THREE.IUniform<THREE.Vector2>
  uReach: THREE.IUniform<number>
  uDrop: THREE.IUniform<number>
  uWidth: THREE.IUniform<number>
  uFlare: THREE.IUniform<number>
  /** Sheet thickness at the lip (m) and speed leaving it (m/s). */
  uThickness: THREE.IUniform<number>
  uSpeed: THREE.IUniform<number>
  uStrength: THREE.IUniform<number>
  uAeration: THREE.IUniform<number>
  /** The pools' absorption: colour left after a distance (m). */
  uCurtainTint: THREE.IUniform<THREE.Color>
  uCurtainDepth: THREE.IUniform<number>
  /** Sets each fall's strands apart from its neighbours'. */
  uSeed: THREE.IUniform<number>
}

/**
 * A free fall. The vertex shader bends a flat strip along the ballistic path
 * P(v) = start + dir·reach·v − z·drop·v². In the fragment shader every strand
 * is found by when it left the lip, so the pattern speeds up and stretches as
 * real water does: a glassy sheet at the top that thins, tears into ropes and
 * frays into beads the farther it drops.
 */
export function createCurtainMaterial(uniforms: GardenUniforms): { material: THREE.MeshPhysicalMaterial; uniforms: CurtainUniforms } {
  const own: CurtainUniforms = {
    uStart: { value: new THREE.Vector3() }, uDirection: { value: new THREE.Vector2(0, -1) },
    uReach: { value: 0.3 }, uDrop: { value: 0.5 }, uWidth: { value: 0.5 }, uFlare: { value: 0.15 }, uThickness: { value: 0.02 }, uSpeed: { value: 1 },
    uStrength: { value: 0 }, uAeration: { value: 0.6 }, uCurtainTint: { value: new THREE.Color(0x57d3dc) }, uCurtainDepth: { value: 0.8 }, uSeed: { value: 0 },
  }
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, roughness: 0.06, metalness: 0, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    envMapIntensity: 1.1, ior: 1.333, specularIntensity: 1,
  })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, own)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform vec3 uStart;
        uniform vec2 uDirection;
        uniform float uReach;
        uniform float uDrop;
        uniform float uWidth;
        uniform float uFlare;
        uniform float uThickness;
        uniform float uSpeed;
        uniform float uGardenTime;
        varying vec2 vCurtainUv;
        varying float vThickness;`)
      .replace('#include <beginnormal_vertex>', `
        // A rounded sheet: the cross-section bulges like a real pouring
        // lip (thicker in the middle), which catches light across its width.
        float cv = uv.y;
        float theta = (uv.x - 0.5) * 3.14159;
        vec3 curtainDir = vec3(uDirection, 0.0);
        vec3 curtainAcross = vec3(-uDirection.y, uDirection.x, 0.0);
        vec3 curtainTangent = normalize(curtainDir * uReach - vec3(0.0, 0.0, 2.0 * uDrop * cv));
        vec3 sheetNormal = normalize(cross(curtainAcross, curtainTangent));
        // Flat where it is still the channel's surface, rounding off as it falls.
        float rounded = smoothstep(0.0, 0.3, cv);
        vec3 objectNormal = normalize(sheetNormal * cos(theta * 0.7) + curtainAcross * sin(theta * 0.7) * 0.6 * rounded);
        #ifdef USE_TANGENT
          vec3 objectTangent = curtainAcross;
        #endif`)
      .replace('#include <begin_vertex>', `
        // Continuity (q = h·v): the sheet leaves the lip as deep as the water
        // over it and thins as gravity accelerates it.
        float fallSpeed = sqrt(uSpeed * uSpeed + 2.0 * 9.81 * uDrop * cv * cv);
        float thickness = uThickness * uSpeed / fallSpeed;
        float sway = sin(cv * 7.0 - uGardenTime * 4.0 + uv.x * 3.0) * 0.006 * cv;
        vec3 transformed = uStart + curtainDir * (uReach * cv) - vec3(0.0, 0.0, uDrop * cv * cv)
          + curtainAcross * ((uv.x - 0.5) * uWidth * (1.0 + uFlare * cv) + sway)
          + sheetNormal * (thickness * (cos(theta) - 1.0) * 0.6 * rounded + sway);
        vThickness = thickness;
        vCurtainUv = uv;`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uFoam;
        uniform float uStrength;
        uniform float uAeration;
        uniform float uWidth;
        uniform float uDrop;
        uniform float uSeed;
        uniform vec3 uCurtainTint;
        uniform float uCurtainDepth;
        varying float vThickness;
        varying vec2 vCurtainUv;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float fallen = uDrop * vCurtainUv.y * vCurtainUv.y;
        // When this water left the lip: strands are constant along it.
        float birth = uGardenTime - sqrt(2.0 * uDrop / 9.81) * vCurtainUv.y;
        float x = (vCurtainUv.x - 0.5) * uWidth + uSeed;
        float ropes = texture2D(uFoam, vec2(x * 1.7, birth * 0.42 + uSeed)).g;
        // Threads finer than a pixel melt into the sheet.
        float resolved = 1.0 - smoothstep(0.2, 0.8, fwidth(x) * 320.0);
        float threads = mix(ropes, texture2D(uFoam, vec2(x * 5.2 + 0.31, birth * 1.15)).g, 0.3 + 0.7 * resolved);
        float beads = texture2D(uFoam, vec2(x * 9.0, birth * 5.5 + uSeed)).b;
        float strand = ropes * 0.58 + threads * 0.42;
        // How far it has come apart: whole at the lip, ropes after a hand's
        // breadth or two, beads after about a metre.
        float torn = smoothstep(0.06, 0.95, fallen) * (0.55 + 0.45 * uAeration);
        float side = min(vCurtainUv.x, 1.0 - vCurtainUv.x);
        float ragged = torn + (1.0 - smoothstep(0.0, 0.2, side)) * smoothstep(0.01, 0.25, fallen) * 0.55;
        float cover = smoothstep(ragged * 0.62 - 0.12, ragged * 0.62 + 0.14, strand);
        cover *= mix(1.0, smoothstep(0.2, 0.62, beads + strand * 0.35), smoothstep(0.45, 1.3, fallen) * 0.8);
        float white = smoothstep(0.5, 0.95, strand * 0.7 + torn * 0.62 + beads * 0.16 * torn);
        float edge = smoothstep(0.0, 0.035, side);
        // Coloured like the pools where it is as thick as they are, at the lip.
        vec3 body = exp(log(max(uCurtainTint, vec3(0.004))) * vThickness * 2.6 / uCurtainDepth);
        diffuseColor.rgb = mix(body, vec3(1.0), 0.15 + 0.85 * white);
        // Glass is seen by its glints: a clear film, white where it holds air.
        diffuseColor.a = uStrength * edge * cover * mix(0.1 + 0.85 * (1.0 - exp(-vThickness * 24.0)), 0.84, white);
        float film = uStrength * edge * cover;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.07, 0.5, white);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        // Ropes are round: the sheet's surface turns across each of them.
        vec2 across = vec2(dFdx(vCurtainUv.x), dFdy(vCurtainUv.x));
        vec2 ropeTurn = vec2(dFdx(strand), dFdy(strand));
        normal = normalize(normal + vec3(clamp(ropeTurn * 2.2, -0.45, 0.45) * resolved, 0.0));`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <opaque_fragment>', `
        // Reflections off the film stand on their own, however clear it is.
        diffuseColor.a = clamp(diffuseColor.a + film * dot(totalSpecular, vec3(0.3333)) * 0.9, 0.0, 1.0);
        #include <opaque_fragment>`)
  }
  material.customProgramCacheKey = () => 'garden-curtain-v9'
  return { material, uniforms: own }
}

/**
 * Spray where falls land: many fine drops thrown up for an instant, and under
 * them a breath of mist. Camera-facing sprites, animated on the GPU from the
 * impact list. `aSeed.w` below 0.12 marks the mist.
 */
export function createDropletMaterial(uniforms: GardenUniforms): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false })
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float aSlot;
        attribute vec4 aSeed;
        uniform vec4 uImpacts[${MAX_IMPACTS}];
        uniform vec4 uImpactLines[${MAX_IMPACTS}];
        uniform float uGardenTime;
        varying vec3 vDrop;`)
      .replace('#include <project_vertex>', `
        int slot = int(aSlot + 0.5);
        vec4 impact = uImpacts[slot], line = uImpactLines[slot];
        bool mist = aSeed.w < 0.12;
        float rate = mist ? 0.55 + aSeed.x * 0.35 : 1.5 + aSeed.x * 1.6;
        float clock = uGardenTime * rate + aSeed.y, life = fract(clock), turn = floor(clock);
        // A new throw every cycle, so no drop retraces its path.
        vec3 dice = fract(sin(vec3(turn + aSeed.x * 91.0, turn * 1.7 + aSeed.y * 57.0, turn * 2.3 + aSeed.z * 73.0)) * vec3(43758.5, 22578.1, 19642.3));
        float angle = dice.x * 6.2831853, seconds = life / rate;
        float throwSpeed = (0.25 + dice.y * 0.75) * sqrt(impact.w);
        vec3 centre = vec3(impact.xy + line.xy * (dice.z * 2.0 - 1.0), line.z);
        vec2 out2 = vec2(cos(angle), sin(angle));
        float size, alpha;
        vec3 velocity = vec3(0.0);
        if (mist) {
          centre.xy += out2 * impact.z * (0.3 + life * 0.9);
          centre.z += 0.02 + life * 0.09 * impact.w;
          size = (0.05 + 0.09 * aSeed.z) * (0.6 + life * 0.9);
          alpha = 0.10 * impact.w * smoothstep(0.0, 0.25, life) * (1.0 - life) * (1.0 - life);
        } else {
          velocity = vec3(out2 * throwSpeed * 0.55, throwSpeed * 1.5 - 9.81 * seconds);
          centre.xy += out2 * (impact.z * 0.45 * dice.y + throwSpeed * 0.55 * seconds);
          centre.z += throwSpeed * 1.5 * seconds - 4.905 * seconds * seconds;
          size = 0.0022 + 0.0042 * aSeed.z * aSeed.z;
          alpha = 0.85 * step(line.z - 0.002, centre.z) * smoothstep(1.0, 0.7, life);
        }
        size *= step(0.02, impact.w);
        vec4 mvPosition = viewMatrix * vec4(centre, 1.0);
        // Drops smear along their flight, as they do to the eye.
        vec2 smear = (viewMatrix * vec4(velocity, 0.0)).xy * 0.006;
        vec2 axis = length(smear) > 1e-5 ? normalize(smear) : vec2(0.0, 1.0);
        mvPosition.xy += axis * position.y * (size + length(smear)) + vec2(axis.y, -axis.x) * position.x * size;
        gl_Position = projectionMatrix * mvPosition;
        vDrop = vec3(position.xy, alpha);`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDrop;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        float fringe = 1.0 - smoothstep(0.0, 1.0, length(vDrop.xy));
        diffuseColor.a = vDrop.z * fringe * (2.0 - fringe);
        if (diffuseColor.a < 0.004) discard;`)
  }
  material.customProgramCacheKey = () => 'garden-spray-v2'
  return material
}

/**
 * Warm sand ground: fine grain, broad mottling and a contact occlusion halo
 * from the plan field. It fades exactly into the background colour so the
 * studio has no visible horizon edge.
 */
export function createGroundMaterial(uniforms: GardenUniforms, center: THREE.Vector2, radius: number): { material: THREE.MeshStandardMaterial; background: THREE.IUniform<THREE.Color> } {
  const background = { value: new THREE.Color(0xf0e7da) }
  const material = new THREE.MeshStandardMaterial({ color: 0xd9c8b0, roughness: 0.93, metalness: 0, envMapIntensity: 0.6 })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, { uBackgroundColor: background, uGroundCenter: { value: center }, uGroundRadius: { value: radius } })
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <dithering_pars_fragment>', `#include <dithering_pars_fragment>
        uniform vec3 uBackgroundColor;
        uniform vec2 uGroundCenter;
        uniform float uGroundRadius;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec2 sandP = vGardenWorld.xy;
        float sand = gardenNoise(sandP * 0.6) * 0.5 + gardenNoise(sandP * 2.3) * 0.3 + gardenNoise(sandP * 9.0) * 0.2;
        float grain = gardenHash(floor(sandP * 220.0));
        diffuseColor.rgb *= 0.93 + sand * 0.1 + (grain - 0.5) * 0.05;`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        vec4 groundField = gardenField(vGardenWorld.xy);
        float outside = groundField.b >= 0.5 ? (groundField.b - 0.5) * 2.0 * 2.0 : 0.0;
        float contact = mix(0.45, 1.0, smoothstep(0.0, 0.9, outside));
        reflectedLight.indirectDiffuse *= contact;
        reflectedLight.directDiffuse *= mix(1.0, contact, 0.3);`)
      .replace('#include <colorspace_fragment>', `#include <colorspace_fragment>
        float groundFade = smoothstep(uGroundRadius * 1.1, uGroundRadius * 2.4, length(vGardenWorld.xy - uGroundCenter));
        gl_FragColor.rgb = mix(gl_FragColor.rgb, uBackgroundColor, groundFade);`)
  }
  material.customProgramCacheKey = () => 'garden-sand-ground-v3'
  return { material, background }
}

export interface ChannelUniforms {
  uChannelFlow: THREE.IUniform<THREE.DataTexture>
}

/**
 * Water running along chutes and troughs: the pools' own water, its depth and
 * speed taken from the simulated discharge sampled along every channel (one
 * texture row each), so the advancing head follows the transit lines.
 */
export function createChannelWaterMaterial(uniforms: GardenUniforms, flow: THREE.DataTexture): { material: THREE.MeshPhysicalMaterial; uniforms: ChannelUniforms } {
  const own: ChannelUniforms = { uChannelFlow: { value: flow } }
  const material = waterMaterial()
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, own)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uChannelFlow;
        attribute float aAlong;
        attribute float aRow;
        attribute float aSide;
        attribute float aLength;
        attribute float aWidth;
        attribute vec3 aHeading;
        varying vec4 vWater;
        varying vec3 vBank;
        float channelFlow(float along) { return texture2D(uChannelFlow, vec2(along, aRow)).r; }`)
      .replace('#include <beginnormal_vertex>', `
        vec3 objectNormal = normalize(vec3(-aHeading.xy * aHeading.z, 1.0));
        #ifdef USE_TANGENT
          vec3 objectTangent = vec3(1.0, 0.0, 0.0);
        #endif`)
      .replace('#include <begin_vertex>', `
        float q = max(channelFlow(aAlong), 0.0), ahead = channelFlow(min(1.0, aAlong + 0.3 / aLength));
        // Critical depth over the channel width, crowned in the middle.
        // Capped just under the channel walls (falls.ts OPEN_DEPTH).
        float depth = clamp(pow(q / (1.705 * aWidth), 0.6667), 0.0, 0.13);
        vec3 transformed = position;
        transformed.z += depth;
        float speed = q / (aWidth * max(depth, 0.01));
        // The head of the water, with nothing ahead of it, is all froth.
        float head = (1.0 - smoothstep(0.0005, 0.006, ahead)) * smoothstep(0.0003, 0.002, q);
        vWater = vec4(depth, aHeading.xy * speed, clamp(head * 0.9 + smoothstep(0.12, 0.5, abs(aHeading.z)) * 0.35, 0.0, 1.0));
        vBank = vec3((1.0 - abs(aSide)) * aWidth * 0.5, 1.0, head);`)
    shader.fragmentShader = applyWaterSurface(shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uRipplesA;
        uniform sampler2D uRipplesB;
        uniform sampler2D uFoam;
        varying vec4 vWater;
        varying vec3 vBank;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float waterDepth = vWater.x, waterChurn = vWater.w, waterShore = vBank.x;
        vec2 waterFlow = vWater.yz;
        if (waterDepth < 0.0012) discard;
        float waterFoamBase = waterChurn * 0.55 + vBank.z * 0.4;
        ${WATER_COLOR_GLSL}
        // Beds of plain ceramic: the light the ripples throw on them runs along.
        waterLight = mix(1.0, gardenCausticAt(riderA, waterDepth), 0.75 * waterFilm);`))
  }
  material.customProgramCacheKey = () => 'garden-channel-water-v8'
  return { material, uniforms: own }
}
