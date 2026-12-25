import * as THREE from 'three'

/**
 * Sunlight from a disc instead of a point: shadows are crisp where things
 * touch and soften with distance, as under a hazy sky.
 *
 * Nothing here is random and nothing jumps. Both steps weigh whole texels of
 * the shadow map, on a coarser lattice for a wider penumbra, by a kernel that
 * falls smoothly to nothing at its rim, so neighbouring pixels see almost the
 * same sum and there is no grain or weave to hide. The receiver's own plane
 * is followed under the kernel: a sloping surface never shades itself.
 *
 * Replaces only this scene's material chunks, never three's global ones.
 */
export class GardenShadows {
  private readonly materials = new WeakSet<THREE.Material>()
  private readonly scale = { value: new THREE.Vector3(1, 1, 1) }
  private readonly softness = { value: 0.08 }
  /** For slow devices: one small fixed kernel, neither searching for covers nor widening. */
  readonly simple = { value: false }
  /** Half the width (lattice steps) of the soft kernel. */
  readonly half = { value: 4 }
  private light = false
  private frame: THREE.WebGLRenderTarget | null = null

  /** Fine shadows look for their covers and widen with distance; light ones do neither. */
  setDetail(detail: 'light' | 'medium' | 'fine'): void {
    this.light = this.simple.value = detail === 'light'
    this.half.value = detail === 'fine' ? 4 : 3
  }

  /**
   * What is seen through the water is drawn a second time, into a picture of
   * its own, and blurred by the ripples: there the light kernel always does.
   */
  private readonly choose = (renderer: THREE.WebGLRenderer): void => {
    this.simple.value = this.light || renderer.getRenderTarget() !== this.frame
  }

  /** Follow the light's fitted shadow camera; `softness` is penumbra radius per metre of separation. */
  update(light: THREE.DirectionalLight, softness: number): void {
    const camera = light.shadow.camera
    this.scale.value.set(camera.far - camera.near, camera.right - camera.left, camera.top - camera.bottom)
    this.softness.value = softness
  }

  apply(scene: THREE.Object3D): void {
    if ((scene as THREE.Scene).isScene) (scene as THREE.Scene).onBeforeRender = (_renderer, _scene, _camera, target) => { this.frame = target as unknown as THREE.WebGLRenderTarget | null }
    scene.traverse(object => {
      const mesh = object as THREE.Mesh
      if (!mesh.isMesh) return
      if (mesh.receiveShadow) mesh.onBeforeRender = this.choose
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (this.materials.has(material)) continue
        this.materials.add(material)
        const compile = material.onBeforeCompile
        const key = material.customProgramCacheKey()
        material.onBeforeCompile = (shader, renderer) => {
          compile.call(material, shader, renderer)
          shader.uniforms.uSunShadowScale = this.scale
          shader.uniforms.uSunSoftness = this.softness
          shader.uniforms.uSunSimple = this.simple
          shader.uniforms.uSunHalf = this.half
          shader.fragmentShader = shader.fragmentShader.replace('#include <shadowmap_pars_fragment>', shadowChunk)
          // Leaves are lit by their crown, not by the way each one faces.
          if (material.side !== THREE.DoubleSide) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>', lightsChunk)
        }
        material.customProgramCacheKey = () => `${key}:garden-sun-disc-v15`
      }
    })
  }
}

// A face turned away from the sun is in its own shade: nothing to look up.
const lightsChunk = THREE.ShaderChunk.lights_fragment_begin.replace(
  /(directLight\.color \*= )(\( directLight\.visible && receiveShadow \) \? getShadow\( directionalShadowMap)/,
  '$1dot( nonPerturbedNormal, directLight.direction ) < - 0.1 ? 0.0 : $2')
const signature = 'float getShadow( sampler2D shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {'
const baseChunk = THREE.ShaderChunk.shadowmap_pars_fragment
const shadowChunk = baseChunk.slice(0, baseChunk.indexOf(signature)) + /* glsl */ `
  uniform vec3 uSunShadowScale;
  uniform float uSunSoftness;
  uniform bool uSunSimple;
  uniform int uSunHalf;
  // Widest penumbra (m): beyond it the shadow of a tall thing just stays soft.
  #define SUN_REACH 0.3
  // How far (as map depth) a cover must stand clear of the receiver's plane:
  // a face rising beside it reaches into the kernel without shading it.
  float sunClearance(vec2 offset) { return 1.6 * min(length(offset * uSunShadowScale.yz), 0.025) / uSunShadowScale.x; }
  #ifdef GARDEN_SIMPLE_SHADOW
    #define SUN_HALF 2
  #else
    #define SUN_HALF (uSunSimple ? 2 : uSunHalf)
  #endif
  // Share of the light that arrives through a round kernel, radius lattice
  // steps wide, of every stride-th texel.
  float sunLattice(sampler2D depths, vec2 size, vec3 p, vec2 slope, vec2 radius, float stride) {
    float middle = floor(stride * 0.5) + 0.5;
    vec2 grid = (p.xy * size - middle) / stride, base = floor(grid);
    float lit = 0.0, total = 0.0;
    for (int j = 1 - SUN_HALF; j <= SUN_HALF; j++) for (int i = 1 - SUN_HALF; i <= SUN_HALF; i++) {
      vec2 cell = base + vec2(i, j), away = cell - grid, r = away / radius;
      float w = 1.0 - dot(r, r);
      if (w <= 0.0) continue;
      w *= w;
      vec2 offset = away * stride / size;
      float open = unpackRGBAToDepth(texture2D(depths, (cell * stride + middle) / size)) - p.z - dot(slope, offset) + sunClearance(offset);
      // A cover shades fully once it stands a centimetre or two clear: a hard
      // test would flip whole texels at once.
      lit += clamp(1.0 + open * uSunShadowScale.x / 0.016, 0.0, 1.0) * w;
      total += w;
    }
    return total > 0.0 ? lit / total : 1.0;
  }
  // Wider kernels step up to a lattice of twice the pitch, cross-faded.
  float sunFilter(sampler2D depths, vec2 size, vec3 p, vec2 slope, float reach) {
    vec2 texels = max(vec2(3.0), reach * size / uSunShadowScale.yz);
    float level = max(0.0, log2(max(texels.x, texels.y) / float(SUN_HALF)));
    float stride = exp2(ceil(level)), fade = level > 0.0 ? 1.0 - smoothstep(0.0, 0.35, level - floor(level)) : 0.0;
    float lit = sunLattice(depths, size, p, slope, texels / stride, stride);
    return fade > 0.0 && ceil(level) > level ? mix(lit, sunLattice(depths, size, p, slope, min(vec2(float(SUN_HALF)), texels * 2.0 / stride), stride * 0.5), fade) : lit;
  }
  // Mean height of whatever really covers part of the sun's disc: a caster at
  // height h only does so within h × softness of the ray to its centre.
  float sunCover(sampler2D depths, vec2 size, vec3 p, vec2 slope) {
    vec2 stride = ceil(SUN_REACH * size / uSunShadowScale.yz / 3.0), middle = floor(stride * 0.5) + 0.5;
    vec2 grid = (p.xy * size - middle) / stride, base = floor(grid);
    float height = 0.0, weight = 0.0;
    for (int j = -2; j <= 3; j++) for (int i = -2; i <= 3; i++) {
      vec2 cell = base + vec2(i, j), offset = (cell - grid) * stride / size;
      float away = length(offset * uSunShadowScale.yz), rim = 1.0 - away * away / (SUN_REACH * SUN_REACH);
      if (rim <= 0.0) continue;
      float depth = unpackRGBAToDepth(texture2D(depths, (cell * stride + middle) / size));
      float above = (p.z - depth) * uSunShadowScale.x, clear = above + dot(slope, offset) * uSunShadowScale.x;
      float w = rim * smoothstep(0.0, 0.05, clear) * (1.0 - smoothstep(0.5, 2.0, away / max(1e-3, above * uSunSoftness + 0.05)));
      height += above * w; weight += w;
    }
    // Where only a thin rod slips between the samples, take it to be high up.
    return (height + 0.03) / (weight + 0.015);
  }
  float sunShadow(sampler2D depths, vec2 size, float bias, vec4 coordinate) {
    vec3 p = coordinate.xyz / coordinate.w;
    p.z += bias;
    // Depth of the receiver's own plane across the map, from its derivatives.
    vec3 px = dFdx(p), py = dFdy(p);
    float determinant = px.x * py.y - px.y * py.x;
    vec2 slope = abs(determinant) > 1e-14 ? vec2(py.y * px.z - px.y * py.z, px.x * py.z - py.x * px.z) / determinant : vec2(0.0);
    // No steeper than ~83° to the light: beyond that its light is spent anyway.
    vec2 perMetre = slope * uSunShadowScale.x / uSunShadowScale.yz;
    float steep = max(1e-4, length(perMetre));
    slope *= min(1.0, 8.0 / steep);
    // Facets of a curved wall that the light only grazes must not shade each other.
    p.z -= (0.002 + 0.006 * min(steep, 8.0)) / uSunShadowScale.x;
    if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z > 1.0) return 1.0;
    #ifdef GARDEN_SIMPLE_SHADOW
      return sunFilter(depths, size, p, slope, 0.06);
    #else
      if (uSunSimple) return sunLattice(depths, size, p, slope, vec2(2.0), 1.0);
      return sunFilter(depths, size, p, slope, min(SUN_REACH, sunCover(depths, size, p, slope) * uSunSoftness * 1.35));
    #endif
  }
  ${signature}
    return mix(1.0, sunShadow(shadowMap, shadowMapSize, shadowBias, shadowCoord), shadowIntensity);
  }
` + baseChunk.slice(baseChunk.indexOf('vec2 cubeToUV('))
