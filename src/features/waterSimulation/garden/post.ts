import * as THREE from 'three'

/**
 * Post-processing for the water gardens, in the order a film camera would:
 * the scene is rendered once into a multisampled half-float (HDR) target,
 * where ambient occlusion is estimated from its depth and laid on before the
 * falls are drawn, bright highlights bloom through a mip chain, and one
 * composite pass exposes, tone maps, grades and dithers the image for the
 * screen. There is no vignette: the backdrop must meet the page colour at the
 * canvas edge without a seam.
 *
 * Tiers trade cost for detail; the renderer steps down when frames run long.
 *   3: 4× MSAA, 16-sample AO, 5-level bloom
 *   2: 4× MSAA,  8-sample AO, 5-level bloom
 *   1: 2× MSAA, no AO,        4-level bloom, small shadow kernel, half-size view through water
 *   0: as 1, but post off (direct tone-mapped render)
 */
export type PostTier = 0 | 1 | 2 | 3

interface TierSpec { samples: number; ao: number; bloom: number }
const TIERS: Record<Exclude<PostTier, 0>, TierSpec> = {
  3: { samples: 4, ao: 16, bloom: 5 },
  2: { samples: 4, ao: 8, bloom: 5 },
  1: { samples: 2, ao: 0, bloom: 4 },
}

/** Look of the finished image. Neutral so glaze and water keep their hues. */
export const GRADE = {
  /** View-space AO radius (m) and strength. */
  aoRadius: 0.4,
  aoIntensity: 3.2,
  aoStrength: 0.62,
  /** Scene-referred threshold and soft knee of the bloom, and its mix. */
  bloomThreshold: 1.05,
  bloomKnee: 0.45,
  bloomStrength: 0.17,
  saturation: 1.08,
  contrast: 0.14,
  shadowTint: [0.975, 0.995, 1.03] as const,
  highlightTint: [1.02, 1.0, 0.975] as const,
}

const QUAD_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }`

const VIEW_GLSL = /* glsl */ `
  uniform sampler2D tDepth;
  uniform mat4 uProjectionInverse;
  vec3 viewAt(vec2 uv, float depth) {
    vec4 p = uProjectionInverse * vec4(vec3(uv, depth) * 2.0 - 1.0, 1.0);
    return p.xyz / p.w;
  }`

/**
 * Scalable ambient obscurance on a disk of view-space radius uRadius. Every
 * position comes from one depth texel and that texel's own centre: sampling
 * between texels snaps depth but not position, which shows as bands wherever
 * the two drift apart. The taps turn through a 4×4 pattern that the blur's
 * four-texel box removes exactly, so no noise is left to see.
 */
const AO_FRAGMENT = /* glsl */ `
  ${VIEW_GLSL}
  uniform mat4 uProjection;
  uniform vec2 uDepthTexel;
  uniform float uRadius;
  uniform float uIntensity;
  uniform float uOrtho;
  varying vec2 vUv;
  vec3 viewTexel(ivec2 texel) {
    texel = clamp(texel, ivec2(0), textureSize(tDepth, 0) - 1);
    return viewAt((vec2(texel) + 0.5) * uDepthTexel, texelFetch(tDepth, texel, 0).r);
  }
  void main() {
    ivec2 cell = ivec2(gl_FragCoord.xy), size = textureSize(tDepth, 0), centre = clamp(cell * 2, ivec2(1), size - 2);
    float depth = texelFetch(tDepth, centre, 0).r;
    if (depth >= 1.0) { gl_FragColor = vec4(1.0, 1e4, 0.0, 1.0); return; }
    vec3 p, r, l, u, d;
    // Resolved depth can hang between two surfaces along their edge, where it
    // belongs to neither; step off such a pixel onto the surface beside it.
    float stray = 0.0;
    for (int attempt = 0; attempt < 2; attempt++) {
      p = viewTexel(centre);
      r = viewTexel(centre + ivec2(1, 0)) - p; l = p - viewTexel(centre - ivec2(1, 0));
      u = viewTexel(centre + ivec2(0, 1)) - p; d = p - viewTexel(centre - ivec2(0, 1));
      stray = max(min(abs(r.z), abs(l.z)), min(abs(u.z), abs(d.z))) / max(abs(r.x), 1e-5);
      if (stray < 8.0) break;
      centre = min(centre + 1, size - 2);
    }
    if (stray >= 8.0) { gl_FragColor = vec4(1.0, -p.z, 0.0, 1.0); return; }
    // Normal from the flatter of the one-sided differences on each axis, so
    // silhouettes don't bend the normals of what lies in front of them.
    vec3 n = normalize(cross(abs(r.z) < abs(l.z) ? r : l, abs(u.z) < abs(d.z) ? u : d));
    float perspective = uOrtho > 0.5 ? 1.0 : 1.0 / max(1e-3, -p.z);
    // Never finer than the texels it reads, nor so wide that taps thin out.
    vec2 texels = 0.5 / uDepthTexel;
    vec2 reach = vec2(uProjection[0][0], uProjection[1][1]) * uRadius * perspective * texels;
    reach *= clamp(max(reach.x, reach.y), 4.0, 120.0) / max(max(reach.x, reach.y), 1e-3);
    // The 16 turns of the pattern, neighbours far apart.
    ivec2 tile = cell & 3;
    float turn = float((tile.x * 5 + tile.y * 7 + (tile.x ^ tile.y) * 2) & 15);
    float angle = turn * 0.3926991, start = fract(turn * 0.4375 + 0.03);
    float occlusion = 0.0;
    for (int i = 0; i < AO_SAMPLES; i++) {
      float f = (float(i) + start) / float(AO_SAMPLES);
      float a = angle + float(i) * 2.3999632;
      ivec2 tap = centre + ivec2(floor(vec2(cos(a), sin(a)) * sqrt(f) * reach + 0.5));
      if (any(lessThan(tap, ivec2(0))) || any(greaterThanEqual(tap, size))) continue;
      vec3 v = viewTexel(tap) - p;
      float vv = dot(v, v);
      float falloff = max(0.0, 1.0 - vv / (uRadius * uRadius));
      occlusion += falloff * falloff * max(0.0, dot(v, n) * inversesqrt(vv + 1e-6) - 0.1);
    }
    float ao = clamp(1.0 - uIntensity * occlusion / float(AO_SAMPLES), 0.0, 1.0);
    gl_FragColor = vec4(ao, -p.z, 0.0, 1.0);
  }`

/**
 * Depth-aware separable blur of the AO (r) guided by its view depth (g). The
 * AO's taps repeat every four texels, so the nine taps are gathered into the
 * four phases of that pattern and each phase counts the same, also beside an
 * edge where half of the taps lie on another surface.
 */
const BLUR_FRAGMENT = /* glsl */ `
  uniform sampler2D tInput;
  uniform vec2 uStep;
  uniform float uOrtho;
  varying vec2 vUv;
  void main() {
    vec2 centre = texture2D(tInput, vUv).rg;
    // Depth tolerance: fixed for an orthographic view, relative in perspective.
    // The surface's own slope across the kernel is allowed for.
    float tolerance = uOrtho > 0.5 ? 0.06 : 0.02 * centre.g;
    float before = texture2D(tInput, vUv - uStep).g, after = texture2D(tInput, vUv + uStep).g;
    float slope = abs(after - centre.g) < abs(centre.g - before) ? after - centre.g : centre.g - before;
    slope = clamp(slope, -tolerance, tolerance);
    vec4 sum = vec4(0.0), total = vec4(0.0);
    for (int i = -4; i <= 4; i++) {
      vec2 s = i == 0 ? centre : texture2D(tInput, vUv + uStep * float(i)).rg;
      int k = abs(i);
      float w = k == 4 ? 0.25 : k == 0 ? 3.5 : 4.0 - float(k);
      w *= max(0.0, 1.0 - abs(s.g - centre.g - slope * float(i)) / tolerance);
      int phase = i & 3;
      sum[phase] += s.r * w; total[phase] += w;
    }
    vec4 found = step(1e-3, total);
    gl_FragColor = vec4(dot(sum / max(total, 1e-3), found) / dot(found, vec4(1.0)), centre.g, 0.0, 1.0);
  }`

/** Lays the occlusion over the scene (multiplied). */
const OCCLUDE_FRAGMENT = /* glsl */ `
  ${VIEW_GLSL}
  uniform sampler2D tAo;
  uniform mat4 uProjection;
  uniform vec2 uAoSize;
  uniform float uAoStrength;
  varying vec2 vUv;
  // Joint bilateral upsample: the half-resolution AO texels that lie at this
  // pixel's depth count, so occlusion never bleeds across silhouettes.
  float occlusion(float z) {
    // Each half-resolution texel was measured at the lower left of its four.
    vec2 p = gl_FragCoord.xy * 0.5 - 0.25;
    vec2 f = fract(p);
    ivec2 base = ivec2(floor(p)), size = ivec2(uAoSize) - 1;
    float sum = 0.0, total = 0.0;
    for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
      vec2 s = texelFetch(tAo, clamp(base + ivec2(i, j), ivec2(0), size), 0).rg;
      float w = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y) + 1e-4;
      w /= 1e-3 + abs(s.g - z) * 40.0;
      sum += s.r * w; total += w;
    }
    return sum / total;
  }
  void main() {
    float depth = texture2D(tDepth, vUv).r;
    if (depth >= 1.0) discard;
    vec3 p = viewAt(vUv, depth);
    // Light that has bounced around a cavity takes on a little warmth.
    float open = mix(1.0, occlusion(-p.z), uAoStrength);
    gl_FragColor = vec4(mix(vec3(open), vec3(1.0), vec3(0.06, 0.03, 0.0) * (1.0 - open)), 1.0);
    // Along an edge it falls on the samples of the surface it was measured on,
    // however that slopes across the pixel, and not on what stands in front.
    float pixel = (uProjection * vec4(p, 1.0)).w / (uProjection[1][1] * uAoSize.y);
    vec4 nearer = uProjection * vec4(p.xy, p.z + 0.01 + 6.0 * pixel, 1.0);
    gl_FragDepth = nearer.z / nearer.w * 0.5 + 0.5;
  }`

const LUMA = 'vec3(0.2126, 0.7152, 0.0722)'

/** 13-tap downsample; the first level also thresholds with a firefly-safe Karis average. */
const DOWN_FRAGMENT = /* glsl */ `
  uniform sampler2D tInput;
  uniform vec2 uTexel;
  uniform float uPrefilter;
  uniform float uExposure;
  uniform float uThreshold;
  uniform float uKnee;
  varying vec2 vUv;
  vec3 tap(float x, float y) { return texture2D(tInput, vUv + uTexel * vec2(x, y)).rgb; }
  float karis(vec3 c) { return 1.0 / (1.0 + dot(c, ${LUMA}) * uExposure); }
  void main() {
    vec3 a = tap(-2.0, 2.0), b = tap(0.0, 2.0), c = tap(2.0, 2.0);
    vec3 d = tap(-2.0, 0.0), e = tap(0.0, 0.0), f = tap(2.0, 0.0);
    vec3 g = tap(-2.0, -2.0), h = tap(0.0, -2.0), i = tap(2.0, -2.0);
    vec3 j = tap(-1.0, 1.0), k = tap(1.0, 1.0), l = tap(-1.0, -1.0), m = tap(1.0, -1.0);
    vec3 color;
    if (uPrefilter > 0.5) {
      vec3 g0 = (a + b + d + e) * 0.25, g1 = (b + c + e + f) * 0.25, g2 = (d + e + g + h) * 0.25, g3 = (e + f + h + i) * 0.25, g4 = (j + k + l + m) * 0.25;
      float w0 = karis(g0) * 0.125, w1 = karis(g1) * 0.125, w2 = karis(g2) * 0.125, w3 = karis(g3) * 0.125, w4 = karis(g4) * 0.5;
      color = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4) * uExposure;
      float brightness = max(color.r, max(color.g, color.b));
      float soft = clamp(brightness - uThreshold + uKnee, 0.0, 2.0 * uKnee);
      soft = soft * soft / (4.0 * uKnee + 1e-5);
      color *= max(soft, brightness - uThreshold) / max(brightness, 1e-5);
    } else {
      color = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
    }
    gl_FragColor = vec4(color, 1.0);
  }`

/** 3×3 tent upsample of the coarser level, added to this level's downsample. */
const UP_FRAGMENT = /* glsl */ `
  uniform sampler2D tCoarse;
  uniform sampler2D tFine;
  uniform vec2 uTexel;
  varying vec2 vUv;
  vec3 tap(float x, float y) { return texture2D(tCoarse, vUv + uTexel * vec2(x, y)).rgb; }
  void main() {
    vec3 up = (tap(-1.0, -1.0) + tap(1.0, -1.0) + tap(-1.0, 1.0) + tap(1.0, 1.0)
      + 2.0 * (tap(0.0, -1.0) + tap(-1.0, 0.0) + tap(1.0, 0.0) + tap(0.0, 1.0)) + 4.0 * tap(0.0, 0.0)) / 16.0;
    gl_FragColor = vec4(texture2D(tFine, vUv).rgb + up, 1.0);
  }`

const COMPOSITE_FRAGMENT = /* glsl */ `
  uniform sampler2D tScene;
  uniform sampler2D tBloom;
  uniform float uBloomStrength;
  uniform float uExposure;
  uniform float uSaturation;
  uniform float uContrast;
  uniform vec3 uShadowTint;
  uniform vec3 uHighlightTint;
  varying vec2 vUv;

  float interleavedNoise(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
  vec3 neutral(vec3 color) {
    const float start = 0.8 - 0.04;
    const float desaturation = 0.15;
    float x = min(color.r, min(color.g, color.b));
    float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
    color -= offset;
    float peak = max(color.r, max(color.g, color.b));
    if (peak < start) return color;
    float d = 1.0 - start;
    float newPeak = 1.0 - d * d / (peak + d - start);
    color *= newPeak / peak;
    float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
    return mix(color, vec3(newPeak), g);
  }
  vec3 encode(vec3 c) {
    c = clamp(c, 0.0, 1.0);
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
  }
  void main() {
    vec3 color = texture2D(tScene, vUv).rgb;
    color = color * uExposure + texture2D(tBloom, vUv).rgb * uBloomStrength;
    color = neutral(color);
    float luma = dot(color, ${LUMA});
    color = max(vec3(0.0), mix(vec3(luma), color, uSaturation));
    color *= mix(uShadowTint, uHighlightTint, smoothstep(0.0, 0.9, luma));
    vec3 display = encode(color);
    display = mix(display, display * display * (3.0 - 2.0 * display), uContrast);
    display += (interleavedNoise(gl_FragCoord.xy) - 0.5) / 255.0;
    gl_FragColor = vec4(display, 1.0);
  }`

/** What the composite pass does to an unoccluded, unbloomed pixel (for inversion). */
export function displayOf(linear: readonly [number, number, number], exposure: number): [number, number, number] {
  let color = linear.map(value => value * exposure)
  const x = Math.min(...color)
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04
  color = color.map(value => value - offset)
  const peak = Math.max(...color), start = 0.76
  if (peak >= start) {
    const d = 1 - start, newPeak = 1 - d * d / (peak + d - start)
    const g = 1 - 1 / (0.15 * (peak - newPeak) + 1)
    color = color.map(value => value * newPeak / peak * (1 - g) + newPeak * g)
  }
  const luma = color[0] * 0.2126 + color[1] * 0.7152 + color[2] * 0.0722
  const tone = Math.min(1, Math.max(0, luma / 0.9)), blend = tone * tone * (3 - 2 * tone)
  return color.map((value, k) => {
    let c = Math.max(0, luma + (value - luma) * GRADE.saturation) * (GRADE.shadowTint[k] + (GRADE.highlightTint[k] - GRADE.shadowTint[k]) * blend)
    c = Math.min(1, Math.max(0, c))
    const s = c < 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055
    return s + (s * s * (3 - 2 * s) - s) * GRADE.contrast
  }) as [number, number, number]
}

/**
 * The scene-linear colour that the composite shows as `display` (an sRGB
 * colour, as authored). Lets the backdrop and the ground's fade meet the
 * page colour exactly, whatever the tone curve and grade.
 */
export function sceneColorFor(display: THREE.Color, exposure: number): THREE.Color {
  const target = display.clone().convertLinearToSRGB()
  const goal: [number, number, number] = [target.r, target.g, target.b]
  const guess: [number, number, number] = [display.r, display.g, display.b]
  // Newton's method with a numerical Jacobian: the tone curve's toe couples
  // the channels (its offset follows the darkest one).
  for (let iteration = 0; iteration < 30; iteration++) {
    const shown = displayOf(guess, exposure)
    const residual = shown.map((value, k) => goal[k] - value)
    if (Math.max(...residual.map(Math.abs)) < 1e-6) break
    const jacobian = [0, 1, 2].map(k => {
      const h = Math.max(1e-6, guess[k] * 1e-4), probe: [number, number, number] = [...guess]
      probe[k] += h
      return displayOf(probe, exposure).map((value, row) => (value - shown[row]) / h)
    })
    // Columns are d(shown)/d(guess_k); solve J·step = residual by Cramer's rule.
    const m = (row: number, column: number) => jacobian[column][row]
    const det3 = (c0: number[], c1: number[], c2: number[]) =>
      c0[0] * (c1[1] * c2[2] - c1[2] * c2[1]) - c1[0] * (c0[1] * c2[2] - c0[2] * c2[1]) + c2[0] * (c0[1] * c1[2] - c0[2] * c1[1])
    const columns = [0, 1, 2].map(column => [0, 1, 2].map(row => m(row, column)))
    const det = det3(columns[0], columns[1], columns[2])
    if (Math.abs(det) < 1e-12) break
    for (let k = 0; k < 3; k++) {
      const replaced = columns.map((column, c) => c === k ? residual : column)
      guess[k] = Math.max(0, guess[k] + det3(replaced[0], replaced[1], replaced[2]) / det)
    }
  }
  return new THREE.Color().setRGB(guess[0], guess[1], guess[2], THREE.LinearSRGBColorSpace)
}

export function postSupported(renderer: THREE.WebGLRenderer): boolean {
  return renderer.capabilities.isWebGL2 && (renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float'))
}

/** Starting tier for this device: software rasterisers and small devices start low. */
export function initialPostTier(renderer: THREE.WebGLRenderer): PostTier {
  if (!postSupported(renderer)) return 0
  const pinned = pinnedPostTier()
  if (pinned !== null) return pinned
  const gl = renderer.getContext()
  const info = gl.getExtension('WEBGL_debug_renderer_info')
  const name = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))
  if (/swiftshader|llvmpipe|software|basic render/i.test(name)) return 1
  const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
  const memory = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined
  return coarse || (memory !== undefined && memory <= 4) ? 2 : 3
}

/** What a device is given to draw: a tier, and at most so many pixels. */
export interface QualityStep { tier: PostTier; pixels: number }
/** From the finest picture down; each step takes a good third off the cost of a frame. */
export const QUALITY_STEPS: readonly QualityStep[] = [
  { tier: 3, pixels: 3_200_000 }, { tier: 2, pixels: 1_900_000 }, { tier: 2, pixels: 1_250_000 },
  { tier: 1, pixels: 1_100_000 }, { tier: 1, pixels: 750_000 }, { tier: 0, pixels: 600_000 },
]
/** The step a device of this tier starts on. */
export const firstStep = (tier: PostTier): number => QUALITY_STEPS.findIndex(step => step.tier === tier)

/** A tier pinned from the address bar (?post=0…3); it then never adapts. */
export function pinnedPostTier(): PostTier | null {
  if (typeof location === 'undefined') return null
  const value = new URLSearchParams(location.search).get('post')
  return value !== null && /^[0-3]$/.test(value) ? Number(value) as PostTier : null
}

const halfFloatTarget = (width: number, height: number, filter: THREE.MagnificationTextureFilter = THREE.LinearFilter) => new THREE.WebGLRenderTarget(width, height, {
  type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: filter, magFilter: filter,
  depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
})

/** Drawn after the pools and the water in vessels, before the falls (5) and their spray. */
const OCCLUSION_ORDER = 4.5

export class GardenPost {
  private spec: TierSpec
  private width = 0
  private height = 0
  private sceneTarget: THREE.WebGLRenderTarget
  private aoTarget: THREE.WebGLRenderTarget
  private aoBlur: THREE.WebGLRenderTarget
  private down: THREE.WebGLRenderTarget[] = []
  private up: THREE.WebGLRenderTarget[] = []
  private readonly quadScene = new THREE.Scene()
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private readonly quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  private aoMaterial: THREE.ShaderMaterial
  private readonly blurMaterial: THREE.ShaderMaterial
  private readonly downMaterial: THREE.ShaderMaterial
  private readonly upMaterial: THREE.ShaderMaterial
  private compositeMaterial: THREE.ShaderMaterial
  private readonly occluder: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>

  constructor(private readonly renderer: THREE.WebGLRenderer, readonly tier: Exclude<PostTier, 0>) {
    // Where the target resolves itself, its depth cannot be read halfway through the scene.
    this.spec = renderer.extensions.has('WEBGL_multisampled_render_to_texture') ? { ...TIERS[tier], ao: 0 } : TIERS[tier]
    const geometry = new THREE.BufferGeometry()
    // One oversized triangle covers the screen without a diagonal seam.
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2))
    this.blurMaterial = this.material(BLUR_FRAGMENT, { tInput: { value: null }, uStep: { value: new THREE.Vector2() }, uOrtho: { value: 1 } })
    this.downMaterial = this.material(DOWN_FRAGMENT, {
      tInput: { value: null }, uTexel: { value: new THREE.Vector2() }, uPrefilter: { value: 0 }, uExposure: { value: 1 },
      uThreshold: { value: GRADE.bloomThreshold }, uKnee: { value: GRADE.bloomKnee },
    })
    this.upMaterial = this.material(UP_FRAGMENT, { tCoarse: { value: null }, tFine: { value: null }, uTexel: { value: new THREE.Vector2() } })
    this.aoMaterial = this.createAoMaterial()
    this.compositeMaterial = this.createCompositeMaterial()
    this.quad = new THREE.Mesh(geometry, this.compositeMaterial)
    this.quad.frustumCulled = false
    this.quadScene.add(this.quad)
    this.occluder = new THREE.Mesh(geometry, this.createOccludeMaterial())
    this.occluder.name = 'garden-occlusion'
    this.occluder.frustumCulled = false
    this.occluder.renderOrder = OCCLUSION_ORDER
    this.occluder.onBeforeRender = (_renderer, _scene, camera) => this.measureOcclusion(camera)
    this.sceneTarget = this.createSceneTarget(1, 1)
    this.aoTarget = halfFloatTarget(1, 1, THREE.NearestFilter)
    this.aoBlur = halfFloatTarget(1, 1, THREE.NearestFilter)
  }

  /** The target the scene is drawn into (shaders are compiled against it). */
  get target(): THREE.WebGLRenderTarget { return this.sceneTarget }

  private material(fragmentShader: string, uniforms: Record<string, THREE.IUniform>, defines: Record<string, number> = {}): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({ vertexShader: QUAD_VERTEX, fragmentShader, uniforms, defines, depthTest: false, depthWrite: false, toneMapped: false })
  }

  private createAoMaterial(): THREE.ShaderMaterial {
    return this.material(AO_FRAGMENT, {
      tDepth: { value: null }, uProjection: { value: new THREE.Matrix4() }, uProjectionInverse: { value: new THREE.Matrix4() },
      uDepthTexel: { value: new THREE.Vector2() }, uRadius: { value: GRADE.aoRadius }, uIntensity: { value: GRADE.aoIntensity }, uOrtho: { value: 1 },
    }, { AO_SAMPLES: Math.max(1, this.spec.ao) })
  }

  private createOccludeMaterial(): THREE.ShaderMaterial {
    const material = this.material(OCCLUDE_FRAGMENT, {
      tDepth: { value: null }, tAo: { value: null }, uProjection: { value: new THREE.Matrix4() }, uProjectionInverse: { value: new THREE.Matrix4() },
      uAoSize: { value: new THREE.Vector2(1, 1) }, uAoStrength: { value: GRADE.aoStrength },
    })
    material.setValues({
      transparent: true, depthTest: true, blending: THREE.CustomBlending, blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor,
      blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    })
    return material
  }

  private createCompositeMaterial(): THREE.ShaderMaterial {
    return this.material(COMPOSITE_FRAGMENT, {
      tScene: { value: null }, tBloom: { value: null }, uBloomStrength: { value: GRADE.bloomStrength }, uExposure: { value: 1 },
      uSaturation: { value: GRADE.saturation }, uContrast: { value: GRADE.contrast },
      uShadowTint: { value: new THREE.Vector3(...GRADE.shadowTint) }, uHighlightTint: { value: new THREE.Vector3(...GRADE.highlightTint) },
    })
  }

  private createSceneTarget(width: number, height: number): THREE.WebGLRenderTarget {
    const target = new THREE.WebGLRenderTarget(width, height, {
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, stencilBuffer: false, generateMipmaps: false, resolveDepthBuffer: false,
      samples: Math.min(this.spec.samples, this.renderer.capabilities.maxSamples),
    })
    // Only the occlusion reads the depth, and resolves it when it does.
    if (this.spec.ao > 0) target.depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType)
    target.texture.name = 'garden-hdr-scene'
    return target
  }

  /** Drawing-buffer size in pixels. */
  setSize(width: number, height: number): void {
    width = Math.max(1, Math.round(width)); height = Math.max(1, Math.round(height))
    if (width === this.width && height === this.height) return
    this.width = width; this.height = height
    this.sceneTarget.setSize(width, height)
    const halfWidth = Math.max(1, width >> 1), halfHeight = Math.max(1, height >> 1)
    this.aoTarget.setSize(halfWidth, halfHeight)
    this.aoBlur.setSize(halfWidth, halfHeight)
    for (const target of [...this.down, ...this.up]) target.dispose()
    this.down = []; this.up = []
    let w = halfWidth, h = halfHeight
    for (let level = 0; level < this.spec.bloom; level++) {
      this.down.push(halfFloatTarget(w, h))
      if (level < this.spec.bloom - 1) this.up.push(halfFloatTarget(w, h))
      w = Math.max(1, w >> 1); h = Math.max(1, h >> 1)
    }
  }

  private pass(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quad.material = material
    this.renderer.setRenderTarget(target)
    this.renderer.render(this.quadScene, this.quadCamera)
  }

  /**
   * Occlusion of what has been drawn so far: the solid scene and the pools. The
   * falls, all holes and clear skin, come after it. Seen by it they would darken
   * whatever shows through and beside them, and it would dull their own white.
   */
  private measureOcclusion(camera: THREE.Camera): void {
    const { renderer, sceneTarget } = this
    const gl = renderer.getContext() as WebGL2RenderingContext
    const { __webglMultisampledFramebuffer: drawn, __webglFramebuffer: resolved } = renderer.properties.get(sceneTarget) as Record<string, WebGLFramebuffer>
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, drawn)
    renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved)
    gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height, gl.DEPTH_BUFFER_BIT, gl.NEAREST)
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null)

    const ao = this.aoMaterial.uniforms
    ao.tDepth.value = sceneTarget.depthTexture
    ao.uProjection.value.copy(camera.projectionMatrix)
    ao.uProjectionInverse.value.copy(camera.projectionMatrixInverse)
    ao.uDepthTexel.value.set(1 / this.width, 1 / this.height)
    ao.uOrtho.value = (camera as THREE.OrthographicCamera).isOrthographicCamera ? 1 : 0
    this.pass(this.aoMaterial, this.aoTarget)
    const blur = this.blurMaterial.uniforms
    blur.uOrtho.value = ao.uOrtho.value
    blur.tInput.value = this.aoTarget.texture
    blur.uStep.value.set(1 / this.aoTarget.width, 0)
    this.pass(this.blurMaterial, this.aoBlur)
    blur.tInput.value = this.aoBlur.texture
    blur.uStep.value.set(0, 1 / this.aoTarget.height)
    this.pass(this.blurMaterial, this.aoTarget)

    const occlude = this.occluder.material.uniforms
    occlude.tDepth.value = sceneTarget.depthTexture
    occlude.tAo.value = this.aoTarget.texture
    occlude.uAoSize.value.set(this.aoTarget.width, this.aoTarget.height)
    occlude.uProjection.value.copy(camera.projectionMatrix)
    occlude.uProjectionInverse.value.copy(camera.projectionMatrixInverse)
    renderer.setRenderTarget(sceneTarget)
  }

  render(scene: THREE.Scene, camera: THREE.Camera, exposure: number): void {
    const renderer = this.renderer
    const size = renderer.getDrawingBufferSize(new THREE.Vector2())
    this.setSize(size.x, size.y)
    renderer.setRenderTarget(this.sceneTarget)
    if (this.spec.ao > 0) scene.add(this.occluder)
    renderer.render(scene, camera)
    scene.remove(this.occluder)
    const shadows = renderer.shadowMap.enabled
    renderer.shadowMap.enabled = false

    const down = this.downMaterial.uniforms
    let source = this.sceneTarget.texture, sourceWidth = this.width, sourceHeight = this.height
    for (let level = 0; level < this.down.length; level++) {
      down.tInput.value = source
      down.uTexel.value.set(1 / sourceWidth, 1 / sourceHeight)
      down.uPrefilter.value = level === 0 ? 1 : 0
      down.uExposure.value = exposure
      this.pass(this.downMaterial, this.down[level])
      source = this.down[level].texture; sourceWidth = this.down[level].width; sourceHeight = this.down[level].height
    }
    const up = this.upMaterial.uniforms
    let coarse = this.down[this.down.length - 1]
    for (let level = this.down.length - 2; level >= 0; level--) {
      up.tCoarse.value = coarse.texture
      up.tFine.value = this.down[level].texture
      up.uTexel.value.set(1 / coarse.width, 1 / coarse.height)
      this.pass(this.upMaterial, this.up[level])
      coarse = this.up[level]
    }

    const composite = this.compositeMaterial.uniforms
    composite.tScene.value = this.sceneTarget.texture
    composite.tBloom.value = coarse.texture
    composite.uBloomStrength.value = GRADE.bloomStrength / this.down.length
    composite.uExposure.value = exposure
    this.pass(this.compositeMaterial, null)
    renderer.shadowMap.enabled = shadows
  }

  dispose(): void {
    for (const target of [this.sceneTarget, this.aoTarget, this.aoBlur, ...this.down, ...this.up]) {
      target.depthTexture?.dispose()
      target.dispose()
    }
    this.quad.geometry.dispose()
    for (const material of [this.aoMaterial, this.blurMaterial, this.downMaterial, this.upMaterial, this.compositeMaterial, this.occluder.material]) material.dispose()
  }
}

/**
 * Watches frame pacing while the garden animates and steps the quality down
 * when frames keep running long. Idle gaps (paused, hidden tab) are ignored.
 * A step that gains nothing shows that the pace is set elsewhere (a screen
 * held at 30 Hz to save power): from then on only a crawl counts as slow.
 */
export class PostGovernor {
  private last = 0
  private average = 16
  private slow = 0
  private limit = 23
  private before = Infinity

  /** Record a drawn frame; returns true when the tier should step down. */
  frame(now: number): boolean {
    const interval = now - this.last
    this.last = now
    if (interval <= 0 || interval > 1000) return false
    this.average += (interval - this.average) * 0.08
    // Well short of 60 fps for a sustained stretch (sooner when very slow).
    if (this.average > this.limit) this.slow += this.average > 90 ? 4 : 1
    else this.slow = Math.max(0, this.slow - 2)
    if (this.slow < 150) return false
    if (this.average > this.before * 0.92) this.limit = 42
    this.slow = 0
    if (this.average <= this.limit) return false
    this.before = this.average
    this.average = 16
    return true
  }
}
