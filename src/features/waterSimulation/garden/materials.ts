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
    /** The opaque scene as three renders it for the pools to refract; the falls, drawn after them, look through it too. */
    uBackdrop: { value: null as THREE.Texture | null },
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

const SWELL_GLSL = /* glsl */ `
  float gardenHash3(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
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
`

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
  float gardenNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(gardenHash(i), gardenHash(i + vec2(1.0, 0.0)), u.x),
      mix(gardenHash(i + vec2(0.0, 1.0)), gardenHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  ${SWELL_GLSL}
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

export function inject(shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> }, uniforms: GardenUniforms) {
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
export const SPECULAR_AA_GLSL = /* glsl */ `#include <lights_physical_fragment>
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
 * drawn: water looking through that picture can tell what stands in front of
 * it from what lies behind. Every opaque material of the scene goes through
 * here, before GardenShadows wraps it; only the studio floor need not, as
 * anything below zero is plain opaque anyway.
 */
export function writeHeight<T extends THREE.Material>(material: T): T {
  const compile = material.onBeforeCompile, key = material.customProgramCacheKey()
  material.onBeforeCompile = (shader, renderer) => {
    compile.call(material, shader, renderer)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vDrawnHeight;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vec4 drawnAt = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          drawnAt = instanceMatrix * drawnAt;
        #endif
        vDrawnHeight = (modelMatrix * drawnAt).z;`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vDrawnHeight;')
      .replace('#include <opaque_fragment>', `#include <opaque_fragment>
        #ifndef TONE_MAPPING
          gl_FragColor.a = clamp(1.0 - vDrawnHeight * 0.1, 0.0, 1.0);
        #endif`)
  }
  material.customProgramCacheKey = () => `${key}:height`
  return material
}

/**
 * Things worn by hands and weather: metal gone uneven under its patina, bone
 * and marble with clouds in them. The pattern belongs to the object, so it
 * turns and falls with it; every instance is cut from another spot.
 */
export function createAgedMaterial(light: THREE.ColorRepresentation, dark: THREE.ColorRepresentation, options: THREE.MeshPhysicalMaterialParameters): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({ color: 0xffffff, ...options })
  const uniforms = { uAgedLight: { value: new THREE.Color(light) }, uAgedDark: { value: new THREE.Color(dark) } }
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAged;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vAged = position;
        #ifdef USE_INSTANCING
          vAged += float(gl_InstanceID) * vec3(1.7, 0.9, 2.3);
        #endif`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vAged;\nuniform vec3 uAgedLight;\nuniform vec3 uAgedDark;\n${SWELL_GLSL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float agedPixel = length(fwidth(vAged));
        float agedCloud = gardenSwell(vAged * 7.0 + gardenSwell(vAged * 3.0).x * 2.0).x * 0.6 + gardenSwell(vAged * 23.0).x * 0.4;
        float agedFine = mix(gardenSwell(vAged * 140.0).x, 0.5, smoothstep(0.002, 0.007, agedPixel));
        float aged = smoothstep(0.28, 0.8, agedCloud * 0.75 + agedFine * 0.25);
        diffuseColor.rgb *= mix(uAgedLight, uAgedDark, aged);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + (aged - 0.4) * 0.28, 0.08, 1.0);`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
  }
  material.customProgramCacheKey = () => 'garden-aged-v1'
  return writeHeight(material)
}

/** What sets one stone apart from another beyond its colour. */
export interface StoneUniforms {
  /** Its darker layers, relative to the body colour. */
  uVein: THREE.IUniform<THREE.Color>
  /** Metal let into the walls above the waterline. */
  uInlay: THREE.IUniform<THREE.Color>
  /** How strongly it shows its layers, its open pores and its crystals (0–1). */
  uStone: THREE.IUniform<THREE.Vector3>
}

export function createStoneUniforms(): StoneUniforms {
  return { uVein: { value: new THREE.Color(0.8, 0.72, 0.62) }, uInlay: { value: new THREE.Color('#a98a5c') }, uStone: { value: new THREE.Vector3(1, 1, 0.3) } }
}

/**
 * Sawn from one block: every cut runs through the same layers in space, which
 * lie as strata on upright faces and open into clouds on level ones. Whatever
 * is finer than a pixel settles to its mean.
 */
const STONE_GLSL = /* glsl */ `
  uniform vec3 uVein;
  uniform vec3 uInlay;
  uniform vec3 uStone;
  /** Colour gain (rgb) and how far a pore is open (a). */
  vec4 stoneAt(vec3 p, float pixel) {
    vec3 broad = vec3(p.xy * 0.45, p.z * 0.7);
    float fold = gardenSwell(broad).x * 1.6 + gardenSwell(p * 1.7 + 4.1).x * 0.34;
    float bed = p.z + fold * 0.13;
    float layer = gardenSwell(vec3(p.xy * 0.6, bed * 7.0)).x;
    float thin = gardenSwell(vec3(p.xy * 1.6 + 9.0, bed * 26.0)).x;
    // Nothing finer than a pixel is worked out at all.
    float hair = 0.5, grain = 0.0, crystal = 0.0, pore = 0.0;
    if (pixel < 0.012) hair = mix(gardenSwell(vec3(p.xy * 4.0 + 3.0, bed * 88.0)).x, 0.5, smoothstep(0.004, 0.012, pixel));
    float strata = smoothstep(0.32, 0.8, layer * 0.34 + thin * 0.4 + hair * 0.26);
    // Level cuts lie along the layers: clouds and drawn-out wisps.
    float cloud = gardenSwell(p * 3.3 + 17.0).x - 0.5;
    float wisp = smoothstep(0.5, 0.85, gardenSwell(vec3(p.x * 2.2 + fold * 1.4, p.y * 9.0 - fold * 2.0, p.z * 3.0)).x);
    vec3 tone = mix(vec3(1.05), uVein, clamp(strata * 0.55 + wisp * 0.16, 0.0, 1.0) * uStone.x) * (1.0 + cloud * 0.1);
    if (pixel < 0.01) {
      grain = (gardenSwell(p * 210.0).x - 0.5) * (1.0 - smoothstep(0.0015, 0.005, pixel));
      crystal = smoothstep(0.72, 0.86, gardenSwell(p * 95.0 + 5.0).x) * (1.0 - smoothstep(0.003, 0.01, pixel));
      // Pores lie along the layers, in some of them only.
      pore = smoothstep(0.7, 0.82, gardenSwell(vec3(p.xy * 62.0, bed * 230.0) + 31.0).x) * smoothstep(0.5, 0.75, thin) * uStone.y * (1.0 - smoothstep(0.0015, 0.005, pixel));
    }
    tone *= 1.0 + grain * 0.09 + crystal * 0.24 * uStone.z;
    return vec4(tone * (1.0 - pore * 0.34), pore);
  }
`

/**
 * Honed stone: a matt body that shows its layers and pores, darker and with a
 * sheen where water keeps it wet. A fine line of metal, let in just above the
 * waterline, is its one ornament; pool floors are ground from the same stone
 * with chips of it cast in. Cavity shading comes from the shoreline field.
 */
export function createStoneMaterial(uniforms: GardenUniforms, kind: 'wall' | 'bed' | 'trim', stone: StoneUniforms = createStoneUniforms()): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({ color: 0xe6dccb, roughness: 0.6, metalness: 0, ior: 1.5, envMapIntensity: 1 })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, stone)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGardenNormal;')
      .replace('#include <defaultnormal_vertex>', '#include <defaultnormal_vertex>\nvGardenNormal = normalize(mat3(modelMatrix) * objectNormal);')
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
      varying vec3 vGardenNormal;`)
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
      .replace('#include <clipping_planes_pars_fragment>', `#include <clipping_planes_pars_fragment>\n${STONE_GLSL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec3 stoneNormal = normalize(vGardenNormal);
        float stonePixel = length(fwidth(vGardenWorld)) * 0.7;
        vec4 stoneTone = ${kind === 'bed' ? 'vec4(vec3(1.0 + (gardenSwell(vGardenWorld * 3.3).x - 0.5) * 0.08), 0.0)' : 'stoneAt(vGardenWorld, stonePixel)'};
        float stoneWet = 0.0, stoneInlay = 0.0;
        diffuseColor.rgb *= stoneTone.rgb;
        ${kind === 'bed' ? /* glsl */ `
          // Chips of the stone, cast in and ground flat.
          for (int k = 0; k < 2; k++) {
            float size = k == 0 ? 0.034 : 0.015;
            vec2 at = vGardenWorld.xy / size + float(k) * 17.3, cell = floor(at);
            float pick = gardenHash(cell + 3.0), lean = gardenHash(cell + 27.0) * 6.283, wide = 0.2 + 0.2 * gardenHash(cell + 51.0);
            vec2 off = at - cell - 0.5 - (vec2(gardenHash(cell + 71.0), gardenHash(cell + 97.0)) - 0.5) * (0.9 - 2.0 * wide);
            off = mat2(cos(lean), sin(lean), -sin(lean), cos(lean)) * off;
            float edge = stonePixel / size, chip = 1.0 - smoothstep(wide - edge, wide + edge, max(abs(off.x) * 1.15 + abs(off.y) * 0.4, abs(off.y) * 1.5));
            vec3 tint = pick < 0.4 ? vec3(1.1) : pick < 0.8 ? mix(vec3(1.0), uVein, 0.4) : mix(vec3(1.0), uVein, 0.85);
            diffuseColor.rgb *= mix(vec3(1.0), tint, chip * step(0.3, gardenHash(cell + 13.0)) * (1.0 - smoothstep(0.25, 0.7, edge)) * 0.8);
          }
          stoneWet = smoothstep(0.0, 0.004, vBed.x);
        ` : kind === 'wall' ? /* glsl */ `
          {
            vec2 beside = gardenUv(vGardenWorld.xy + stoneNormal.xy * 0.06);
            ivec2 shoreSize = textureSize(uShore, 0);
            float line = texelFetch(uShore, clamp(ivec2(beside * vec2(shoreSize)), ivec2(0), shoreSize - 1), 0).g;
            float upright = 1.0 - smoothstep(0.12, 0.3, abs(stoneNormal.z));
            if (line > -50.0 && upright > 0.0) {
              float rise = vGardenWorld.z - line, tall = max(fwidth(vGardenWorld.z), 1e-4);
              stoneInlay = clamp((0.0055 - abs(rise - 0.062)) / tall + 0.5, 0.0, 1.0) * min(1.0, 0.011 / tall) * upright;
              // Where the level steps from one pool to the next the line stops short, like a joint.
              vec2 along = normalize(vec2(-stoneNormal.y, stoneNormal.x)) * 0.09;
              for (int side = -1; side <= 1; side += 2) {
                vec2 next = gardenUv(vGardenWorld.xy + stoneNormal.xy * 0.06 + along * float(side));
                if (abs(texelFetch(uShore, clamp(ivec2(next * vec2(shoreSize)), ivec2(0), shoreSize - 1), 0).g - line) > 0.004) stoneInlay = 0.0;
              }
              vec4 water = gardenSurface(vGardenWorld.xy + stoneNormal.xy * 0.07);
              // Capillary damp and the last wave's reach: a soft, uneven margin.
              float reach = 0.022 + 0.03 * gardenSwell(vec3(vGardenWorld.xy * 7.0, 1.0)).x;
              if (water.y > 0.002) stoneWet = (1.0 - smoothstep(reach * 0.5, reach, vGardenWorld.z - water.x)) * upright;
            }
          }
        ` : ''}
        diffuseColor.rgb *= mix(vec3(1.0), ${kind === 'bed' ? 'vec3(0.94, 0.95, 0.95)' : 'vec3(0.74, 0.72, 0.69)'}, stoneWet);
        diffuseColor.rgb = mix(diffuseColor.rgb, uInlay, stoneInlay);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + (stoneTone.g - 0.95) * 0.25 + stoneTone.a * 0.2, 0.2, 1.0);
        roughnessFactor = mix(mix(roughnessFactor, 0.24, stoneWet * ${kind === 'bed' ? '0.4' : '0.9'}), 0.36, stoneInlay);`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor, 1.0, stoneInlay);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          // Honed by hand: flat to a few thousandths of slope.
          vec3 bend = gardenSwell(vGardenWorld * 5.0).yzw * 0.007;
          float near = 1.0 - smoothstep(0.0015, 0.005, stonePixel);
          if (near > 0.0) bend += gardenSwell(vGardenWorld * 120.0).yzw * 0.018 * near * (1.0 - stoneInlay);
          normal = normalize(normal - mat3(viewMatrix) * (bend - stoneNormal * dot(bend, stoneNormal)));
        }`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>
        {
          // Stone that looks down mirrors the basin beside it, not the distant
          // ground: bright, and of its own colour.
          float down = inverseTransformDirection(reflect(-geometryViewDir, geometryNormal), viewMatrix).z;
          vec3 beside = iblIrradiance * RECIPROCAL_PI;
          #if NUM_DIR_LIGHTS > 0
            beside += directionalLights[0].color * 0.13;
          #endif
          beside *= diffuseColor.rgb;
          float basin = 1.0 - smoothstep(-0.2, 0.2, down);
          radiance = mix(radiance, beside, basin);
        }`)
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
  material.customProgramCacheKey = () => `garden-stone-${kind}-v1`
  return writeHeight(material)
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
  float waterGrain = 0.8 + 0.2 * smoothstep(0.25, 0.75, bubbles * 0.6 + foamLace.x * 0.4);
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
      // Bubbles shade one another: thick foam has a grain.
      totalDiffuse = mix(body, max(totalDiffuse * waterGrain, body * 1.1), waterFoam);
      totalSpecular *= waterFilm * (1.0 - waterFoam * 0.8);
    }
  #endif
`

/** Foam and slopes from everything that falls into the water around a point. */
export const IMPACT_GLSL = /* glsl */ `
  uniform vec4 uImpacts[${MAX_IMPACTS}];
  uniform vec4 uImpactLines[${MAX_IMPACTS}];
  uniform int uImpactCount;
  /** Offset from the nearest point of landing line i to p. */
  vec2 impactOffset(int i, vec2 p) {
    vec2 d = p - uImpacts[i].xy, line = uImpactLines[i].xy;
    float l2 = dot(line, line);
    return l2 > 1e-6 ? d - line * clamp(dot(d, line) / l2, -1.0, 1.0) : d;
  }
  /**
   * Whether water at height z is what landing i falls on (0–1). It carries its
   * pool's mean level, and at its foot the water stands up to 0.15 m higher;
   * pools above and below the falls are more than 0.4 m apart.
   */
  float impactOn(int i, float z) { return 1.0 - smoothstep(0.16, 0.3, abs(uImpactLines[i].z - z)); }
`

function applyWaterSurface(fragmentShader: string): string {
  return fragmentShader
    .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
      roughnessFactor = mix(roughnessFactor + waterChurn * 0.08, 0.62, waterFoam);`)
    .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
      {
        // Looking across it, a ripple's far side hides behind its crest: none
        // turns so far away that it would mirror the ground instead of the sky.
        vec3 n = inverseTransformDirection(normalize(normal + mat3(viewMatrix) * vec3(-waterSlope, 0.0)), viewMatrix);
        vec3 v = isOrthographic ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]) : normalize(cameraPosition - vGardenWorld);
        n = normalize(n + v * max(0.0, 0.55 * max(v.z, 0.0) + 0.06 - dot(n, v)));
        normal = normalize((viewMatrix * vec4(n, 0.0)).xyz);
      }`)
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
    shader.uniforms.transmissionSamplerMap = uniforms.uBackdrop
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
          float above = aVessel > 0.5 ? depth : lip.y;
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
          float on = impactOn(i, poolLevel);
          if (on <= 0.0) continue;
          vec2 d = impactOffset(i, position.xy);
          float r = length(d) + 1e-4;
          float envelope = exp(-r * 2.6) * smoothstep(0.0, 0.06, r) * uImpacts[i].w * on * 0.0045 * offBank;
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
        // The source's bowl is tinted by its dish as well, not by the thin flow over it alone.
        vWater = vec4(depth + (onRibbon ? max(-aRibbon.x, 0.0) * 0.45 : 0.0), flow, clamp(churn, 0.0, 1.0));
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
        // Strands land unevenly, now here and now there.
        float gust = texture2D(uFoam, vGardenWorld.xy * 1.9 + uGardenTime * vec2(0.23, 0.31)).a * texture2D(uFoam, vGardenWorld.yx * 1.3 - uGardenTime * vec2(0.29, 0.17)).a;
        gust = smoothstep(0.1, 0.45, gust);
        float struck = 0.0, lumps = texture2D(uFoam, vGardenWorld.xy * 2.6 + uGardenTime * vec2(-0.17, 0.26)).a * 0.6 + texture2D(uFoam, vGardenWorld.yx * 5.3 + uGardenTime * vec2(0.31, 0.22)).a * 0.4;
        for (int i = 0; i < ${MAX_IMPACTS}; i++) {
          if (i >= uImpactCount) break;
          float on = impactOn(i, vGardenWorld.z);
          if (on <= 0.0) continue;
          vec2 d = impactOffset(i, vGardenWorld.xy);
          float distance = length(d), r = distance / max(uImpacts[i].z, 0.03), strength = uImpacts[i].w * on;
          // White only where it lands, then a fringe that thins out quickly.
          float landing = exp(-r * r * 1.4) * strength;
          waterFoamBase = max(waterFoamBase, landing * (0.55 + 0.45 * gust) + exp(-r * 0.62) * strength * (0.3 + 0.34 * gust));
          waterChurn = max(waterChurn, landing);
          struck = max(struck, exp(-r * r / (0.02 + 1.1 * lumps * lumps)) * smoothstep(0.35, 0.75, strength));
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
        // Right where it strikes no water shows between the bubbles.
        waterFoam = max(waterFoam, smoothstep(0.3, 0.85, struck * (0.55 + 0.9 * froth)) * waterFilm);
        waterSlope += ringSlope;`))
  }
  material.customProgramCacheKey = () => 'garden-water-v19'
  return material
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
        // The light on the bed gathers from the mouth on: the pool's strip before it has none.
        vBank = vec3((1.0 - abs(aSide)) * aWidth * 0.5, smoothstep(0.0, 0.6, aAlong * aLength), head);`)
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
        waterLight = mix(1.0, gardenCausticAt(riderA, waterDepth), 0.75 * waterFilm * vBank.y);`))
  }
  material.customProgramCacheKey = () => 'garden-channel-water-v9'
  return { material, uniforms: own }
}
