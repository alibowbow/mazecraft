import * as THREE from 'three'
import { inject, SPECULAR_AA_GLSL, type GardenUniforms } from './materials'

/**
 * Falling water as a body, not a sheet: a closed skin around a stream whose
 * thickness is worked out strand by strand. The same thickness shapes the
 * skin, tears it into ropes and holes, bends the light behind it and decides
 * where it froths, so all of them move together, at the speed of the water.
 */

/** Vertices across each face, along the fall, and over the lip before it. */
const ACROSS = 22, ALONG = 46, LIP = 5
/** Drops that break away from each fall. */
const STRAYS = 26

/**
 * `position` holds: across the stream (−1 to 1), face (1 outer, −1 inner),
 * way (−1 to 0 up to the lip, 0 to 1 falling). After the skin follow the
 * stray drops: `position` on a unit ball and in `aStray` which one, from 1.
 */
export function createFallGeometry(): THREE.BufferGeometry {
  const positions: number[] = [], index: number[] = [], rows = LIP + ALONG
  for (const face of [1, -1]) {
    const base = positions.length / 3
    for (let i = 0; i <= rows; i++) for (let j = 0; j <= ACROSS; j++) {
      // Closer together at the rounded edges, and near the lip.
      const way = i < LIP ? i / LIP - 1 : ((i - LIP) / ALONG) ** 1.15
      positions.push(Math.sin((j / ACROSS - 0.5) * Math.PI), face, way)
      if (i === rows || j === ACROSS) continue
      const a = base + i * (ACROSS + 1) + j, b = a + ACROSS + 1
      if (face > 0) index.push(a, b, a + 1, a + 1, b, b + 1)
      else index.push(a, a + 1, b, a + 1, b + 1, b)
    }
  }
  const strays = new Array(positions.length / 3).fill(0)
  const ball = new THREE.OctahedronGeometry(1, 1), points = ball.attributes.position
  for (let k = 1; k <= STRAYS; k++) for (let i = 0; i < points.count; i++) {
    index.push(positions.length / 3)
    positions.push(points.getX(i), points.getY(i), points.getZ(i))
    strays.push(k)
  }
  ball.dispose()
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('aStray', new THREE.Float32BufferAttribute(strays, 1))
  geometry.setIndex(index)
  return geometry
}

export interface FallUniforms {
  /** The water's surface at the lip. */
  uStart: THREE.IUniform<THREE.Vector3>
  uDirection: THREE.IUniform<THREE.Vector2>
  /** Speed over the lip, outwards and downwards (m/s), and the time it takes to fall (s). */
  uLaunch: THREE.IUniform<THREE.Vector3>
  /** The water's way up to the lip: how far it runs and how far it sinks (m). */
  uLip: THREE.IUniform<THREE.Vector2>
  uFallWidth: THREE.IUniform<number>
  /** Share by which it spreads (or draws in, below 0) on its way down. */
  uGather: THREE.IUniform<number>
  uThickness: THREE.IUniform<number>
  uStrength: THREE.IUniform<number>
  uAeration: THREE.IUniform<number>
  /** Seconds since it began to pour, and since it stopped (negative while it pours). */
  uPoured: THREE.IUniform<THREE.Vector2>
  /** The pools' absorption: colour left after a distance (m). */
  uFallTint: THREE.IUniform<THREE.Color>
  uFallDepth: THREE.IUniform<number>
  /** Sets each fall's strands apart from its neighbours'. */
  uSeed: THREE.IUniform<number>
}

const FALL_BODY_GLSL = /* glsl */ `
  uniform sampler2D uFoam;
  uniform vec3 uLaunch;
  uniform vec2 uPoured;
  uniform float uFallWidth;
  uniform float uGather;
  uniform float uThickness;
  uniform float uStrength;
  uniform float uAeration;
  uniform float uSeed;
  /** Everything goes by the time since the lip, negative on the way up to it. */
  float fallDrop(float t) { t = max(t, 0.0); return (uLaunch.y + 4.905 * t) * t; }
  float fallSpeed(float t) { return length(vec2(uLaunch.x, uLaunch.y + 9.81 * max(t, 0.0))); }
  /** Half the stream's width: surface tension draws a free sheet in. */
  float fallReach(float t) {
    return 0.5 * uFallWidth * (1.0 + uGather * t / max(uLaunch.z, 1e-3)) * (1.0 - 0.13 * (1.0 - exp(-4.0 * fallDrop(t))));
  }
  /**
   * Half the thickness of the strand that left the lip t seconds ago at s
   * (−1 to 1 across): nothing or less where the stream has torn.
   */
  float fallHalf(float s, float t, float lod) {
    float drop = fallDrop(t), birth = uGardenTime - t, x = s * 0.5 * uFallWidth;
    // Whole at the lip, ropes after a hand's breadth or two, drops after a metre.
    float torn = smoothstep(0.02, 0.7, drop) * (0.6 + 0.4 * uAeration), weak = 1.0 - uStrength;
    x += (textureLod(uFoam, vec2(x * 0.9 + uSeed, birth * 0.6 + uSeed * 5.0), max(1.0, lod - 1.0)).a - 0.5) * 0.2 * min(drop, 0.8);
    float rope = textureLod(uFoam, vec2(x * 0.62 + uSeed * 3.0, birth * 0.9), lod).g;
    float cord = textureLod(uFoam, vec2(x * 1.5 + 0.37, birth * 2.3 + uSeed), lod + 1.2).g;
    float lump = clamp((rope * 0.62 + cord * 0.38 - 0.52) * 4.6, -1.3, 1.5);
    // Short waves run down it, whatever it left behind at the lip.
    float waves = textureLod(uFoam, vec2(x * 0.55 + uSeed * 9.0, birth * 0.5 + x * 0.2), lod + 1.0).b - 0.62;
    float body = 1.0 + lump * mix(0.16, 1.35, max(torn, weak * 0.8)) + waves * mix(0.12, 0.7, torn) - weak * 0.55 + torn * 0.3;
    // The free edges roll up into a rim, and fray.
    float side = abs(s), free = smoothstep(0.0, 0.16, drop);
    body += smoothstep(0.66, 0.9, side) * free * (0.55 - torn * 0.35);
    body -= smoothstep(0.35, 1.0, side) * free * 2.6 * max(0.0, textureLod(uFoam, vec2(x * 0.5 + uSeed, birth * 1.7), lod + 1.0).a - 0.47) * 3.0;
    // Cords neck and part into drops.
    float neck = textureLod(uFoam, vec2(x * 2.6 + uSeed, birth * 3.1), lod + 1.6).b;
    body -= smoothstep(0.2, 0.95, drop) * (0.4 + 0.6 * uAeration) * max(0.0, 0.85 - neck) * 1.8;
    // The head of a pour is a bulge, its tail runs thin.
    float ragged = textureLod(uFoam, vec2(x * 1.3 + uSeed * 7.0, uSeed), 2.0).g - 0.5;
    float ahead = uPoured.x - t + ragged * 0.12, behind = t - uPoured.y - ragged * 0.2;
    body = body * (1.0 + 0.8 * exp(-max(ahead, 0.0) * 18.0)) - 3.0 * (1.0 - smoothstep(0.0, 0.05, ahead)) - 2.6 * (1.0 - smoothstep(0.0, 0.2, behind));
    float thick = uThickness * length(uLaunch.xy) / fallSpeed(t);
    // A jet is round, a sheet flat with round edges, square where it fills its channel.
    float blunt = uThickness > uFallWidth * 0.24 ? 2.0 : mix(60.0, 3.5, smoothstep(0.0, 0.12, drop));
    return 0.5 * thick * body * sqrt(max(0.0, 1.0 - pow(side, blunt)));
  }
`

const OPTICS_UNIFORMS_GLSL = /* glsl */ `
  uniform vec3 uFallTint;
  uniform float uFallDepth;
  uniform sampler2D uBackdrop;
  uniform sampler2D uRipplesA;
  uniform mat4 projectionMatrix;
`

const SIGHT_GLSL = /* glsl */ `
  vec3 sight = isOrthographic ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]) : normalize(cameraPosition - vGardenWorld);`

/**
 * What a body of clear water shows: the scene behind it, bent and tinted, its
 * own faint glow and, where it is broken, white. Expects `fallNormal`,
 * `sight`, half its thickness `thick` (m) and `air` (0–1).
 */
const OPTICS_GLSL = /* glsl */ `
  {
    float facing = clamp(dot(fallNormal, sight), 0.0, 1.0);
    float path = min(2.0 * thick / max(facing, 0.35), 0.12);
    // The scene behind, displaced as through a lens of this shape.
    vec3 bend = refract(-sight, fallNormal, 0.75) + sight;
    vec3 through = vGardenWorld + bend * (0.045 + path);
    vec4 seen = projectionMatrix * viewMatrix * vec4(through, 1.0);
    vec4 behind = textureLod(uBackdrop, clamp(seen.xy / seen.w * 0.5 + 0.5, 0.002, 0.998), air * 2.5);
    vec3 scene = behind.rgb, glow = totalDiffuse * sqrt(uFallTint);
    // That picture shows the pools' beds without their water: put it back.
    float ground = (1.0 - behind.a) * 10.0;
    if (sight.z > 0.05 && behind.a < 0.9995 && ground < through.z) {
      vec4 pool = gardenSurface(through.xy - sight.xy * (through.z - ground) / sight.z);
      float under = max(pool.x - ground, 0.0) * (1.0 - smoothstep(0.005, 0.04, pool.x - ground - pool.y));
      scene = scene * exp(log(max(uFallTint, vec3(0.004))) * under * 2.3 / uFallDepth) + glow * 0.42 * (1.0 - exp(-under * 3.4 / uFallDepth));
    }
    vec3 absorbed = exp(log(max(uFallTint, vec3(0.004))) * path * 1.5 / uFallDepth);
    float fresnel = 0.02 + 0.98 * pow(1.0 - facing, 5.0);
    vec3 body = (scene * absorbed + glow * (1.0 - exp(-path * 6.0 / uFallDepth))) * (1.0 - fresnel);
    totalDiffuse = mix(body, max(totalDiffuse, body), air);
    totalSpecular *= 1.0 - air * 0.6;
  }
`

export function createFallMaterial(uniforms: GardenUniforms): { material: THREE.MeshPhysicalMaterial; uniforms: FallUniforms } {
  const own: FallUniforms = {
    uStart: { value: new THREE.Vector3() }, uDirection: { value: new THREE.Vector2(0, -1) }, uLaunch: { value: new THREE.Vector3(1, 0, 0.3) },
    uLip: { value: new THREE.Vector2() }, uFallWidth: { value: 0.5 }, uGather: { value: 0 }, uThickness: { value: 0.02 }, uStrength: { value: 0 },
    uAeration: { value: 0.6 }, uPoured: { value: new THREE.Vector2(1e3, -1) }, uFallTint: { value: new THREE.Color(0x57d3dc) }, uFallDepth: { value: 0.8 }, uSeed: { value: 0 },
  }
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, roughness: 0.05, metalness: 0, transparent: true, envMapIntensity: 1.1, ior: 1.333, specularIntensity: 1,
  })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, own)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform vec3 uStart;
        uniform vec2 uDirection;
        uniform vec2 uLip;
        uniform float uGardenTime;
        attribute float aStray;
        ${FALL_BODY_GLSL}
        /** Across (−1 to 1), seconds since the lip, face; 2 marks a drop. */
        varying vec3 vStrand;
        varying vec3 vAlong;`)
      .replace('#include <beginnormal_vertex>', `
        float toLip = min(position.z, 0.0), t = max(position.z, 0.0) * uLaunch.z, drop = fallDrop(t);
        vec3 outwards = vec3(uDirection, 0.0), across = vec3(-uDirection.y, uDirection.x, 0.0);
        vec3 along = position.z < 0.0 && uLip.x > 0.004 ? vec3(uDirection * uLip.x, -uLip.y) : vec3(uDirection * uLaunch.x, -uLaunch.y - 9.81 * t);
        along = normalize(along);
        vec3 skin = cross(along, across);
        vec3 objectNormal = skin * position.y;
        #ifdef USE_TANGENT
          vec3 objectTangent = across;
        #endif`)
      .replace('#include <begin_vertex>', `
        float half0 = max(fallHalf(position.x, t, 2.0), 0.0004), reach = fallReach(t);
        // No two parcels leave the lip quite alike, and each keeps its own course.
        vec2 stray = vec2(uSeed * 7.0 + position.x * uFallWidth * 0.45, (uGardenTime - t) * 0.85);
        float faster = textureLod(uFoam, stray, 2.0).a - 0.5, sideways = textureLod(uFoam, stray.yx * 0.7 + 0.31, 2.0).a - 0.5;
        float fringe = (textureLod(uFoam, vec2(sign(position.x) * 0.23 + uSeed, (uGardenTime - t) * 1.1), 1.0).a - 0.7) * pow(abs(position.x), 3.0);
        vec3 transformed = uStart + outwards * (uLaunch.x * t * (1.0 + faster * 0.34) + uLip.x * toLip) - vec3(0.0, 0.0, drop + uLip.y * toLip)
          + across * (position.x * reach * (1.0 + fringe * min(1.0, drop * 2.2) * 0.7) + sideways * 0.14 * min(drop, 0.7))
          + skin * (position.y * half0 - 0.5 * uThickness * length(uLaunch.xy) / fallSpeed(t)) * smoothstep(-1.0, -0.3, position.z);
        vStrand = vec3(position.x, t + toLip * uLip.x / uLaunch.x, position.y);
        vAlong = along;
        if (aStray > 0.5) {
          // Drops thrown off the edges and the ropes: each fall is a new one.
          float cycle = uLaunch.z * 1.08, clock = uGardenTime / cycle + fract(aStray * 0.6180340 + uSeed), turn = floor(clock);
          vec4 dice = fract(sin(vec4(1.0, 1.7, 2.3, 3.1) * (turn * 0.731 + aStray * 12.9898 + uSeed * 78.233)) * vec4(43758.5, 22578.1, 19642.3, 31415.9));
          t = fract(clock) * cycle; drop = fallDrop(t);
          float side = dice.x < 0.5 ? -1.0 : 1.0, s = dice.y < 0.6 ? side * (0.86 + 0.2 * dice.x) : dice.x * 2.0 - 1.0;
          float size = mix(0.0022, 0.0062, dice.z * dice.z) * smoothstep(0.02, 0.12, drop) * smoothstep(0.0, 0.5, uStrength)
            * step(t, uPoured.x) * step(uPoured.y, t);
          vec3 flight = normalize(vec3(uDirection * uLaunch.x, -uLaunch.y - 9.81 * t));
          transformed = uStart + vec3(uDirection * uLaunch.x * t * (1.0 + (dice.w - 0.45) * 0.5), -drop)
            + across * (s * fallReach(t) + side * dice.w * 0.16 * t) + position * size + flight * dot(position, flight) * size * (0.25 + 0.8 * dice.w);
          vStrand = vec3(size, t, 2.0);
          vAlong = position;
        }`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <color_pars_fragment>', `#include <color_pars_fragment>
        uniform vec2 uDirection;
        ${OPTICS_UNIFORMS_GLSL}
        ${FALL_BODY_GLSL}
        /** Across (−1 to 1), seconds since the lip, face; 2 marks a drop. */
        varying vec3 vStrand;
        varying vec3 vAlong;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float t = vStrand.y, speed = fallSpeed(t), reach = fallReach(t);
        // Metres per pixel, across the strands and along them.
        vec2 pixel = vec2(fwidth(vStrand.x) * reach, fwidth(t) * speed) + 1e-5;
        float lod = clamp(log2(max(pixel.x, pixel.y * 0.4) * 160.0), 0.0, 5.0);
        float thick = fallHalf(vStrand.x, t, lod);
        float cover = smoothstep(0.0, max(0.0007, fwidth(thick) * 0.8), thick);
        bool stray = vStrand.z > 1.5;
        if (stray) { thick = vStrand.x * 0.8; cover = 1.0; }
        if (cover < 0.01) discard;
        vec2 grain = max(vec2(0.005, 0.008), pixel);
        float inner = vStrand.x > 0.0 ? -1.0 : 1.0;
        vec2 slope = vec2((fallHalf(vStrand.x + inner * grain.x / reach, t, lod) - thick) * inner, fallHalf(vStrand.x, t + grain.y / speed, lod) - thick) / grain;
        slope = clamp(slope, -1.3, 1.3);
        vec3 across = vec3(-uDirection.y, uDirection.x, 0.0), along = normalize(vAlong);
        // Finer than the skin itself: ripples stretched along the way it falls.
        vec2 riding = vec2(vStrand.x * uFallWidth * 2.1 + uSeed * 3.0, (uGardenTime - t) * 0.75);
        slope += (textureLod(uRipplesA, riding, lod + 0.5).xy - 0.5) * mix(0.35, 1.0, smoothstep(0.0, 0.4, fallDrop(t)));
        vec3 fallNormal = stray ? along : normalize(cross(along, across) * vStrand.z - across * slope.x - along * slope.y);
        float drop = fallDrop(t), torn = smoothstep(0.0, 0.5, drop);
        // Air is drawn in where it breaks: along the tears first, then all through.
        vec2 lace = vec2(vStrand.x * uFallWidth * 1.35 + uSeed, (uGardenTime - t) * 2.2);
        vec4 web = textureLod(uFoam, lace, lod + 1.0);
        float ripped = 1.0 - smoothstep(0.0, 0.007, thick);
        float air = torn * (0.45 + 0.55 * uAeration) * smoothstep(0.42, 0.95, web.r * 0.5 + web.b * 0.35 + torn * 0.45 + ripped * 0.3);
        if (stray) air = 0.35;
        diffuseColor.rgb = vec3(0.95, 0.975, 0.985);
        diffuseColor.a = cover * 0.94;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.05, 0.55, air);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        // A strand seen edge-on still shows its near side.
        ${SIGHT_GLSL}
        fallNormal = normalize(fallNormal + sight * max(0.0, 0.3 - dot(fallNormal, sight)));
        normal = normalize((viewMatrix * vec4(fallNormal, 0.0)).xyz);`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <transmission_fragment>', OPTICS_GLSL)
  }
  material.customProgramCacheKey = () => 'garden-falling-water-v1'
  return { material, uniforms: own }
}

export interface VesselWaterUniforms { uFallTint: THREE.IUniform<THREE.Color>; uFallDepth: THREE.IUniform<number> }

/** The level water standing in a bucket, pot or tray: the same water as the falls it feeds. */
export function createVesselWaterMaterial(uniforms: GardenUniforms): { material: THREE.MeshPhysicalMaterial; uniforms: VesselWaterUniforms } {
  const own: VesselWaterUniforms = { uFallTint: { value: new THREE.Color(0x57d3dc) }, uFallDepth: { value: 0.8 } }
  const material = new THREE.MeshPhysicalMaterial({ color: 0xf2f9fb, roughness: 0.05, metalness: 0, transparent: true, ior: 1.333, specularIntensity: 1 })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, own)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <color_pars_fragment>', `#include <color_pars_fragment>\n${OPTICS_UNIFORMS_GLSL}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${SIGHT_GLSL}
        // It never quite settles: small waves cross from two sides.
        vec2 slope = texture2D(uRipplesA, vGardenWorld.xy * 1.7 + uGardenTime * vec2(0.21, 0.13)).xy
          + texture2D(uRipplesA, vGardenWorld.yx * 1.2 - uGardenTime * vec2(0.17, 0.11)).xy - 1.0;
        vec3 fallNormal = normalize(inverseTransformDirection(normal, viewMatrix) + vec3(slope * 0.3, 0.0));
        float thick = 0.05, air = 0.0;
        normal = normalize((viewMatrix * vec4(fallNormal, 0.0)).xyz);`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <transmission_fragment>', OPTICS_GLSL)
  }
  material.customProgramCacheKey = () => 'garden-vessel-water-v1'
  return { material, uniforms: own }
}
