import * as THREE from 'three'
import { IMPACT_GLSL, inject, MAX_IMPACTS, SPECULAR_AA_GLSL, type GardenUniforms } from './materials'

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
  /** 1 where it leaves a vessel's still water, 0 where an open channel brings it. */
  uStanding: THREE.IUniform<number>
  uFallWidth: THREE.IUniform<number>
  /** Share by which it spreads (or draws in, below 0) on its way down. */
  uGather: THREE.IUniform<number>
  uThickness: THREE.IUniform<number>
  uStrength: THREE.IUniform<number>
  uAeration: THREE.IUniform<number>
  /** Seconds since it began to pour, and since it stopped (negative while it pours). */
  uPoured: THREE.IUniform<THREE.Vector2>
  /** Falls that have passed since the garden was opened: the stray drops' own clock. */
  uTurns: THREE.IUniform<number>
  /** The vessel it lands in: centre and heading; from and to along that, half its width, level of its water (far below for none). */
  uBasin: THREE.IUniform<THREE.Vector4>
  uBasinSpan: THREE.IUniform<THREE.Vector4>
  /** The pools' absorption: colour left after a distance (m). */
  uFallTint: THREE.IUniform<THREE.Color>
  uFallDepth: THREE.IUniform<number>
  /** Seconds each part of the stream has to fall, from one edge to the other: what it lands on need not be level. */
  uFeet: THREE.IUniform<Float32Array>
  /** Cups it runs through on its way: how far down the first lets it go, from each to the next (0 for none, m), and the last one's number. */
  uCups: THREE.IUniform<THREE.Vector3>
  /** 1 where it lands in a vessel, whose walls keep it together. */
  uHeld: THREE.IUniform<number>
  /** Sets each fall's strands apart from its neighbours'. */
  uSeed: THREE.IUniform<number>
}

/** How many parts of a stream's width have a foot of their own. */
export const FEET = 5
/**
 * The falls' own clock starts over after this long (s), a whole number of
 * turns for everything that runs down with the water: what left the lip a
 * moment ago needs finer steps than a clock that has run for hours can give.
 */
export const FALL_CLOCK = 100

const FALL_BODY_GLSL = /* glsl */ `
  uniform sampler2D uFoam;
  uniform vec3 uLaunch;
  uniform vec2 uPoured;
  uniform vec2 uLip;
  uniform float uFallWidth;
  uniform float uGather;
  uniform float uThickness;
  uniform float uStrength;
  uniform float uAeration;
  uniform float uSeed;
  uniform float uFeet[${FEET}];
  uniform float uFallClock;
  uniform float uHeld;
  uniform vec3 uCups;
  /** Everything goes by the time since the lip, negative on the way up to it. */
  float fallDrop(float t) { t = max(t, 0.0); return (uLaunch.y + 4.905 * t) * t; }
  float fallSpeed(float t) { return length(vec2(uLaunch.x, uLaunch.y + 9.81 * max(t, 0.0))); }
  /** Half the stream's width: surface tension draws a free sheet in. */
  float fallReach(float t) {
    if (uCups.y > 0.0) {
      // Out of the foot of each cup, drawn together before it reaches the next.
      float cup = (fallDrop(t) - uCups.x) / uCups.y;
      return 0.5 * uFallWidth * mix(1.0, 0.42, smoothstep(0.0, 0.5, cup - clamp(floor(cup), -1.0, uCups.z)));
    }
    return 0.5 * uFallWidth * (1.0 + uGather * t / max(uLaunch.z, 1e-3)) * (1.0 - 0.15 * (1.0 - exp(-6.0 * fallDrop(t))));
  }
  /** Seconds to the foot of the strand at s. */
  float fallFoot(float s) {
    float at = clamp(s * 0.5 + 0.5, 0.0, 0.9999) * ${(FEET - 1).toFixed(1)};
    int k = int(at);
    return mix(uFeet[k], uFeet[k + 1], fract(at));
  }
  /** Mean thickness: the same water all the way down, faster or drawn together. */
  float fallThick(float t) { return uThickness * length(uLaunch.xy) / fallSpeed(t) * 0.5 * uFallWidth / max(fallReach(t), 0.01); }
  /** How far it has broken up (0–1): whole at the lip, in ropes after a hand's breadth or two; a short fall sooner. */
  float fallTorn(float drop) { return smoothstep(0.01, clamp(fallDrop(uLaunch.z) * 1.1, 0.2, 0.7), drop); }
  /** Its edges fray: they wander in and out, further the deeper it falls. */
  float fallEdge(float s, float t) {
    float drop = fallDrop(t), birth = uFallClock - t, side = sign(s) * 0.29 + uSeed;
    float wander = textureLod(uFoam, vec2(side, birth * 1.3), 1.0).a * 0.65 + textureLod(uFoam, vec2(side * 1.7 + 0.13, birth * 3.1), 1.5).a * 0.35;
    return 1.0 - smoothstep(0.0, 0.3, drop) * (0.03 + 0.15 * fallTorn(drop)) * smoothstep(0.3, 0.7, wander);
  }
  /**
   * How far the strand stands out from the stream's mean course (m), both its
   * faces alike: no two parcels leave the lip quite alike.
   */
  float fallSway(float s, float t, float lod) {
    float drop = fallDrop(t), birth = uFallClock - t, x = s * 0.5 * uFallWidth;
    float strand = textureLod(uFoam, vec2(x * 0.86 + uSeed * 2.3, birth * 0.55 + uSeed), lod + 0.8).g;
    float gust = textureLod(uFoam, vec2(x * 0.7 + uSeed * 7.0, birth * 0.8), lod + 1.0).a;
    float sway = ((strand - 0.5) * 0.05 + (gust - 0.5) * 0.045) * smoothstep(0.0, 0.3, drop) + (gust - 0.5) * 0.07 * smoothstep(0.2, 1.0, drop);
    return sway * (1.0 - uHeld * (1.0 - smoothstep(0.02, 0.16, (fallFoot(s) - t) * fallSpeed(t))));
  }
  /**
   * Half the thickness of the strand that left the lip t seconds ago at s
   * (−1 to 1 across): nothing or less where the stream has torn.
   */
  float fallHalf(float s, float t, float lod) {
    float drop = fallDrop(t), birth = uFallClock - t, x = s * 0.5 * uFallWidth, loose = smoothstep(0.0, 0.04, drop);
    float torn = fallTorn(drop) * (0.6 + 0.4 * uAeration), weak = (1.0 - uStrength) * loose;
    x += (textureLod(uFoam, vec2(x * 0.9 + uSeed, birth * 0.6 + uSeed * 5.0), max(1.0, lod - 1.0)).a - 0.5) * 0.2 * min(drop, 0.8);
    float rope = textureLod(uFoam, vec2(x * 0.62 + uSeed * 3.0, birth * 0.9), lod).g;
    float cord = textureLod(uFoam, vec2(x * 1.5 + 0.37, birth * 2.3 + uSeed), lod + 1.2).g;
    float lump = clamp((rope * 0.62 + cord * 0.38 - 0.52) * 4.6, -1.3, 1.5);
    // Short waves run down it, whatever it left behind at the lip.
    float waves = textureLod(uFoam, vec2(x * 0.55 + uSeed * 9.0, birth * 0.5 + x * 0.2), lod + 1.0).b - 0.62;
    float body = 1.0 + lump * mix(0.3 * loose, 1.35, max(torn, weak * 0.8)) + waves * mix(0.2 * loose, 0.7, torn) - (1.0 - uStrength) * 0.55 + torn * 0.3;
    // The free edges roll up into a rim.
    float side = abs(s);
    body += smoothstep(0.66, 0.9, side) * loose * (0.55 - torn * 0.35);
    // Cords neck and part into drops.
    float neck = textureLod(uFoam, vec2(x * 2.6 + uSeed, birth * 3.1), lod + 1.6).b;
    body -= smoothstep(0.2, 0.95, drop) * (0.4 + 0.6 * uAeration) * max(0.0, 0.85 - neck) * 1.8;
    // The head of a pour runs in fingers with round, heavy tips and its tail in threads; beyond them there is none.
    float fallen = max(t, 0.0), rate = fallSpeed(t), ahead = (uPoured.x - fallen) * rate, behind = (fallen - uPoured.y) * rate;
    if (ahead < 0.45 || behind < 0.45) {
      float across = s * 0.5 * uFallWidth, cell = across / 0.052 + 0.55 * sin(across * 23.0 + uSeed * 40.0) + uSeed * 19.0, u = fract(cell) * 2.0 - 1.0;
      float dice = fract(sin(floor(cell) * 12.9898 + uSeed * 78.233) * 43758.5453), domed = sqrt(max(0.0, 1.0 - u * u));
      float reaching = min(0.16, 0.02 + 0.3 * drop), tip = ahead + 0.026 - loose * (dice * reaching + 0.02 * (1.0 - domed)), end = behind + 0.04 - loose * dice * 0.24;
      float parted = max(1.0 - smoothstep(0.35, 1.0, ahead / (reaching + 0.05)), 1.0 - smoothstep(0.0, 0.4, behind)) * smoothstep(0.015, 0.11, drop);
      body *= mix(1.0, domed * 1.35, parted) * (1.0 + 0.7 * loose * exp(-max(tip, 0.0) * 22.0))
        * sqrt(clamp(tip / 0.022, 0.0, 1.0)) * smoothstep(0.0, 0.3, end);
      if (tip <= 0.0 || end <= 0.0) body = -1.0;
    }
    // A jet is round, a sheet flat with round edges, square where it still fills its channel.
    float thick = fallThick(t), blunt = mix(mix(60.0, 3.5, smoothstep(0.0, 0.12, drop)), 2.0, smoothstep(0.1, 0.35, thick / max(2.0 * fallReach(t), 0.01)) * (uLip.x > 0.0 ? smoothstep(0.0, 0.06, drop) : 1.0));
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

/** The small waves on a vessel's water, which never quite settles: they cross from two sides. */
const VESSEL_SLOPE_GLSL = /* glsl */ `
  vec2 vesselSlope(vec2 p) {
    return (texture2D(uRipplesA, p * 1.7 + uGardenTime * vec2(0.21, 0.13)).xy
      + texture2D(uRipplesA, p.yx * 1.2 - uGardenTime * vec2(0.17, 0.11)).xy - 1.0) * 0.3;
  }
`

const SIGHT_GLSL = /* glsl */ `
  vec3 sight = isOrthographic ? vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]) : normalize(cameraPosition - vGardenWorld);`

/**
 * What a body of clear water shows: the scene behind it, bent and tinted, its
 * own faint glow and, where it is broken, white. Expects `fallNormal`,
 * `sight`, half its thickness `thick` (m), `air` (0–1), and how strongly it
 * colours (`dense`) and glows (`milky`); `ropes` widens the bend (m), for
 * strands too fine for the skin to carry, and `smear` draws the scene out
 * along them, each strand by its own `shift`.
 */
const OPTICS_GLSL = /* glsl */ `
  {
    float facing = clamp(dot(fallNormal, sight), 0.0, 1.0);
    float path = min(2.0 * thick / max(facing, 0.35), 0.12);
    // The scene behind, displaced as through a lens of this shape.
    vec3 bend = refract(-sight, fallNormal, 0.75) + sight;
    vec3 through = vGardenWorld + bend * (0.045 + path + ropes);
    // Drawn out along the strands, three looks deep. Whatever is seen there
    // higher up than the water stands in front of it, not behind.
    vec4 behind = vec4(0.0);
    float looks = 1e-4;
    for (int i = -1; i <= 1; i++) {
      vec3 aim = through + smear * (shift + 0.62 * float(i));
      vec4 seen = projectionMatrix * viewMatrix * vec4(aim, 1.0);
      vec4 look = textureLod(uBackdrop, clamp(seen.xy / seen.w * 0.5 + 0.5, 0.002, 0.998), air * 2.0 + ropes * 16.0);
      float clear = look.a > 0.9995 || sight.z < 0.05 ? 1.0 : 1.0 - smoothstep(0.02, 0.08, (1.0 - look.a) * 10.0 - max(aim.z, vGardenWorld.z));
      behind += look * clear; looks += clear;
    }
    if (looks < 0.3) {
      vec4 seen = projectionMatrix * viewMatrix * vec4(vGardenWorld, 1.0);
      behind = textureLod(uBackdrop, seen.xy / seen.w * 0.5 + 0.5, 0.0); looks = 1.0;
    }
    behind /= looks;
    // Sunlit metal is brighter than white: water would only burn out with it.
    vec3 scene = min(behind.rgb, vec3(1.0)), glow = totalDiffuse * sqrt(uFallTint);
    // That picture shows beds and pails without their water: put it back.
    float ground = (1.0 - behind.a) * 10.0;
    if (sight.z > 0.05 && behind.a < 0.9995 && ground < through.z) {
      vec2 at = through.xy - sight.xy * (through.z - ground) / sight.z;
      vec4 pool = gardenSurface(at);
      float under = max(pool.x - ground, 0.0) * smoothstep(0.015, 0.07, texture2D(uShore, gardenUv(at)).x);
      // What lies deeper than that pool's bed is seen past it, not through it.
      under *= 1.0 - smoothstep(0.03, 0.12, pool.x - pool.y - ground);
      vec4 basin = fallBasin(through, sight);
      if (basin.w > 0.5 && ground < basin.z - 0.004) under = 0.06;
      scene = scene * exp(log(max(uFallTint, vec3(0.004))) * under * 2.3 / uFallDepth) + glow * 0.42 * (1.0 - exp(-under * 3.4 / uFallDepth));
    }
    // Thin water keeps a little more of its colour than it would: it belongs to the pools it joins.
    vec3 absorbed = exp(log(max(uFallTint, vec3(0.004))) * 0.12 * pow(path / 0.12, 0.6) * dense / uFallDepth);
    float fresnel = 0.02 + 0.98 * pow(1.0 - facing, 5.0);
    vec3 body = (scene * absorbed + glow * (1.0 - exp(-path * milky / uFallDepth))) * (1.0 - fresnel);
    totalDiffuse = mix(body, max(totalDiffuse, body), air);
    totalSpecular *= 1.0 - air * 0.6;
  }
`

export function createFallMaterial(uniforms: GardenUniforms, clock: THREE.IUniform<number> = { value: 0 }): { material: THREE.MeshPhysicalMaterial; uniforms: FallUniforms } {
  const own: FallUniforms = {
    uStart: { value: new THREE.Vector3() }, uDirection: { value: new THREE.Vector2(0, -1) }, uLaunch: { value: new THREE.Vector3(1, 0, 0.3) },
    uLip: { value: new THREE.Vector2() }, uStanding: { value: 0 }, uFallWidth: { value: 0.5 }, uGather: { value: 0 }, uThickness: { value: 0.02 }, uStrength: { value: 0 },
    uAeration: { value: 0.6 }, uPoured: { value: new THREE.Vector2(1e3, -1) }, uTurns: { value: 0 },
    uBasin: { value: new THREE.Vector4(0, 0, 1, 0) }, uBasinSpan: { value: new THREE.Vector4(0, 0, 0, -100) }, uFallTint: { value: new THREE.Color(0x57d3dc) }, uFallDepth: { value: 0.8 }, uFeet: { value: new Float32Array(FEET) }, uCups: { value: new THREE.Vector3() }, uHeld: { value: 0 }, uSeed: { value: 0 },
  }
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, roughness: 0.05, metalness: 0, transparent: true, envMapIntensity: 1.1, ior: 1.333, specularIntensity: 1,
  })
  Object.assign((material as THREE.MeshPhysicalMaterial & { defines: Record<string, string> }).defines, { GARDEN_SIMPLE_SHADOW: '' })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, own, { uFallClock: clock })
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform vec3 uStart;
        uniform vec2 uDirection;
        uniform float uStanding;
        uniform float uTurns;
        uniform float uGardenTime;
        attribute float aStray;
        ${FALL_BODY_GLSL}
        /** Across (−1 to 1), seconds since the lip, face (2 marks a drop), share of the way up to the lip still ahead. */
        varying vec4 vStrand;
        varying vec3 vAlong;`)
      .replace('#include <beginnormal_vertex>', `
        float toLip = min(position.z, 0.0), t = max(position.z, 0.0) * uLaunch.z, drop = fallDrop(t);
        vec3 outwards = vec3(uDirection, 0.0), across = vec3(-uDirection.y, uDirection.x, 0.0);
        vec3 along = position.z < 0.0 && uLip.x > 0.004 ? vec3(uDirection * uLip.x, -2.0 * uLip.y * (1.0 + position.z)) : vec3(uDirection * uLaunch.x, -uLaunch.y - 9.81 * t);
        along = normalize(along);
        vec3 skin = cross(along, across);
        vec3 objectNormal = aStray > 0.5 ? position : skin * position.y;
        #ifdef USE_TANGENT
          vec3 objectTangent = across;
        #endif`)
      .replace('#include <begin_vertex>', `
        float half0 = max(fallHalf(position.x, t, 2.0), 0.0004), reach = fallReach(t);
        // Strands lean apart slowly: nothing in the air pushes them to and fro on the way down.
        float sideways = textureLod(uFoam, vec2((uFallClock - t) * 0.17 + 0.31, uSeed * 4.9 + position.x * uFallWidth * 0.6), 2.0).a - 0.5;
        // At the lip a deep stream bends sharply: its inner face keeps outside the middle of that bend, or it would fold over.
        float pace = length(vec2(uLaunch.x, uLaunch.y + 9.81 * t)), bend = pace * pace * pace / (9.81 * max(uLaunch.x, 0.05));
        vec3 transformed = uStart + outwards * (uLaunch.x * t + uLip.x * toLip) - vec3(0.0, 0.0, drop + uLip.y * toLip * (2.0 + toLip))
          + across * (position.x * reach * fallEdge(position.x, t) + sideways * 0.12 * min(drop, 0.8))
          + skin * (max((position.y * half0 - 0.5 * fallThick(t)) * smoothstep(-1.0, -0.3, position.z), -0.8 * bend) + fallSway(position.x, t, 2.0));
        vStrand = vec4(position.x, t + toLip * uLip.x / uLaunch.x, position.y, -toLip);
        vAlong = along;
        if (aStray > 0.5) {
          // Drops thrown off the edges and the ropes: each fall is a new one.
          float cycle = uLaunch.z * 1.08, clock = uTurns + fract(aStray * 0.6180340 + uSeed), turn = floor(clock);
          vec4 dice = fract(sin(vec4(1.0, 1.7, 2.3, 3.1) * (turn * 0.731 + aStray * 12.9898 + uSeed * 78.233)) * vec4(43758.5, 22578.1, 19642.3, 31415.9));
          t = fract(clock) * cycle; drop = fallDrop(t);
          float side = dice.x < 0.5 ? -1.0 : 1.0, s = dice.y < 0.6 ? side * (0.86 + 0.2 * dice.x) : dice.x * 2.0 - 1.0;
          float size = mix(0.0022, 0.0062, dice.z * dice.z) * smoothstep(0.02, 0.12, drop) * smoothstep(0.0, 0.5, uStrength)
            // A few run ahead of the head, a few lag behind the tail.
            * step(t, uPoured.x + dice.y * 0.05) * step(uPoured.y - dice.x * 0.08, t);
          vec3 flight = normalize(vec3(uDirection * uLaunch.x, -uLaunch.y - 9.81 * t));
          transformed = uStart + vec3(uDirection * uLaunch.x * t * (1.0 + (dice.w - 0.45) * 0.5), -drop)
            + across * (s * fallReach(t) + side * dice.w * 0.16 * t) + position * size + flight * dot(position, flight) * size * (0.25 + 0.8 * dice.w);
          vStrand = vec4(size, t, 2.0, 0.0);
          vAlong = position;
        }`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        // Up to the lip it lies on the channel's own water: ahead of that by a hair, or the two would flicker.
        if (aStray < 0.5 && position.z <= 0.0 && uStanding < 0.5) {
          vec4 nearer = projectionMatrix * (mvPosition + vec4(0.0, 0.0, 0.015, 0.0));
          gl_Position.z = nearer.z / nearer.w * gl_Position.w;
        }`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <color_pars_fragment>', `#include <color_pars_fragment>
        uniform vec2 uDirection;
        uniform float uStanding;
        uniform vec4 uBasin;
        uniform vec4 uBasinSpan;
        ${OPTICS_UNIFORMS_GLSL}
        ${FALL_BODY_GLSL}
        ${VESSEL_SLOPE_GLSL}
        varying vec4 vStrand;
        varying vec3 vAlong;
        /** Where the line of sight enters the water of the vessel below: w is 1 if it does. */
        vec4 fallBasin(vec3 from, vec3 sight) {
          vec2 at = from.xy - sight.xy * (from.z - uBasinSpan.w) / sight.z, away = at - uBasin.xy;
          float along = dot(away, uBasin.zw), across = abs(uBasin.z * away.y - uBasin.w * away.x);
          return vec4(at, uBasinSpan.w, from.z > uBasinSpan.w && along > uBasinSpan.x && along < uBasinSpan.y && across < uBasinSpan.z ? 1.0 : 0.0);
        }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float t = vStrand.y, speed = fallSpeed(t), reach = fallReach(t), drop = fallDrop(t), standing = uStanding * vStrand.w;
        // Metres per pixel, across the strands and along them.
        vec2 pixel = vec2(fwidth(vStrand.x) * reach, fwidth(t) * speed) + 1e-5;
        float lod = clamp(log2(max(pixel.x, pixel.y * 0.4) * 160.0), 0.0, 5.0);
        float thick = fallHalf(vStrand.x, t, lod);
        float cover = smoothstep(0.0, max(0.0007, fwidth(thick) * 0.8), thick);
        bool stray = vStrand.z > 1.5;
        if (stray) { thick = vStrand.x * 0.8; cover = 1.0; }
        // It fades in over an open channel's own water.
        else cover *= mix(1.0 - smoothstep(0.1, 1.0, vStrand.w), 1.0, uStanding);
        // On the way up to the lip its underside lies on the bed.
        if (cover < 0.01 || (vStrand.z < -0.5 && vStrand.w > 0.0)) discard;
        vec2 lace = vec2(vStrand.x * uFallWidth * 1.35 + uSeed, (uFallClock - t) * 2.2);
        vec4 web = textureLod(uFoam, lace, lod + 1.0);
        // The way left to what it lands on: the pool's own surface, or a vessel.
        float left = (fallFoot(stray ? 0.0 : vStrand.x) - t) * speed;
        if (uHeld < 0.5) left = min(left, max(vGardenWorld.z - gardenSurface(vGardenWorld.xy).x, 0.0) + step(0.2, left));
        // Its strands dive in one by one; no edge runs along the water.
        if (!stray) cover *= smoothstep(0.0, 0.012 + 0.05 * web.a, left);
        if (cover < 0.01) discard;
        vec2 grain = max(vec2(0.008, 0.013), pixel);
        float inner = vStrand.x > 0.0 ? -1.0 : 1.0, beside = vStrand.x + inner * grain.x / reach, later = t + grain.y / speed;
        vec2 slope = vec2((fallHalf(beside, t, lod) - thick) * inner, fallHalf(vStrand.x, later, lod) - thick) / grain;
        slope = clamp(slope, -1.3, 1.3);
        float course = fallSway(vStrand.x, t, lod);
        vec2 sway = vec2((fallSway(beside, t, lod) - course) * inner, fallSway(vStrand.x, later, lod) - course) / grain;
        vec3 across = vec3(-uDirection.y, uDirection.x, 0.0), along = normalize(vAlong);
        // Finer than the skin itself: ripples stretched along the way it falls.
        vec2 riding = vec2(vStrand.x * uFallWidth * 2.1 + uSeed * 3.0, (uFallClock - t) * 0.75);
        slope += (textureLod(uRipplesA, riding, lod + 0.5).xy - 0.5) * mix(0.35, 1.0, smoothstep(0.0, 0.4, drop)) * (1.0 - standing);
        vec3 fallNormal = stray ? along : normalize((cross(along, across) - across * sway.x - along * sway.y) * vStrand.z - across * slope.x - along * slope.y
          + vec3(vesselSlope(vGardenWorld.xy), 0.0) * standing);
        float torn = fallTorn(drop);
        // Air is drawn in where it breaks: along the tears first, then all through, and where it strikes.
        float ripped = 1.0 - smoothstep(0.0, 0.007, thick), foot = 1.0 - smoothstep(0.0, 0.04 + 0.16 * web.a, left);
        float air = torn * (0.45 + 0.55 * uAeration) * smoothstep(0.42, 0.95, web.r * 0.5 + web.b * 0.35 + torn * 0.45 + ripped * 0.3 + foot * 0.35);
        if (stray) air = 0.35;
        // Over a vessel's lip it is still as deep as the water it comes from.
        thick = max(thick, 0.05 * smoothstep(0.0, 0.4, standing));
        float dense = mix(mix(1.8, 3.0, smoothstep(0.0, 0.09, drop)), 1.5, smoothstep(0.0, 0.6, standing)), milky = mix(3.0, 6.0, standing), ropes = max(0.1 * smoothstep(0.0, 0.1, drop), 0.12 * uStanding * (1.0 - standing));
        // Each strand is a wavy lens of its own: it draws what lies behind it out along the fall.
        float lane = textureLod(uFoam, vec2(vStrand.x * uFallWidth * 1.15 + uSeed * 6.0, (uFallClock - t) * 0.35), lod + 0.5).g
          + 0.6 * textureLod(uFoam, vec2(vStrand.x * uFallWidth * 2.9 + uSeed * 2.0, (uFallClock - t) * 0.8), lod + 1.0).g;
        vec3 smear = stray ? vec3(0.0) : along * (0.03 + 0.17 * smoothstep(0.0, 0.25, drop)) * (1.0 - standing);
        float shift = (lane - 0.8) * 2.4;
        diffuseColor.rgb = vec3(0.95, 0.975, 0.985);
        diffuseColor.a = cover;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.05, 0.55, air);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        // A strand seen edge-on still shows its near side.
        ${SIGHT_GLSL}
        fallNormal = normalize(fallNormal + sight * max(0.0, 0.3 - dot(fallNormal, sight)));
        // Froth scatters light from all around, most of it from the sky above.
        normal = normalize((viewMatrix * vec4(normalize(fallNormal + vec3(0.0, 0.0, 1.6 * air)), 0.0)).xyz);`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <transmission_fragment>', OPTICS_GLSL)
  }
  material.customProgramCacheKey = () => 'garden-falling-water-v6'
  return { material, uniforms: own }
}

export interface VesselWaterUniforms { uFallTint: THREE.IUniform<THREE.Color>; uFallDepth: THREE.IUniform<number> }

/** The level water standing in a bucket, pot or tray: the same water as the falls it feeds. */
export function createVesselWaterMaterial(uniforms: GardenUniforms): { material: THREE.MeshPhysicalMaterial; uniforms: VesselWaterUniforms } {
  const own: VesselWaterUniforms = { uFallTint: { value: new THREE.Color(0x57d3dc) }, uFallDepth: { value: 0.8 } }
  const material = new THREE.MeshPhysicalMaterial({ color: new THREE.Color().setRGB(0.95, 0.975, 0.985), roughness: 0.05, metalness: 0, transparent: true, envMapIntensity: 1.1, ior: 1.333, specularIntensity: 1 })
  Object.assign((material as THREE.MeshPhysicalMaterial & { defines: Record<string, string> }).defines, { GARDEN_SIMPLE_SHADOW: '' })
  material.onBeforeCompile = shader => {
    inject(shader, uniforms)
    Object.assign(shader.uniforms, own)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <color_pars_fragment>', `#include <color_pars_fragment>
        ${OPTICS_UNIFORMS_GLSL}
        uniform sampler2D uFoam;
        ${IMPACT_GLSL}
        ${VESSEL_SLOPE_GLSL}
        vec4 fallBasin(vec3 from, vec3 sight) { return vec4(0.0); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        // Whatever falls in whitens it and sends out rings.
        float air = 0.0;
        vec2 rings = vec2(0.0);
        vec4 lace = texture2D(uFoam, vGardenWorld.xy * 2.7 + uGardenTime * vec2(0.35, 0.21));
        for (int i = 0; i < ${MAX_IMPACTS}; i++) {
          if (i >= uImpactCount) break;
          if (abs(uImpactLines[i].z - vGardenWorld.z) > 0.05) continue;
          vec2 d = impactOffset(i, vGardenWorld.xy);
          float away = length(d), r = away / max(uImpacts[i].z, 0.03), strength = uImpacts[i].w;
          air = max(air, smoothstep(0.35, 0.95, exp(-r * r * 0.9) * min(1.0, strength * 1.6) + (lace.r * 0.5 + lace.b * 0.4 - 0.35)) * exp(-r * 0.6));
          rings += d / max(away, 1e-3) * cos(away * 58.0 - uGardenTime * 15.0) * exp(-away * 4.2) * strength * 0.2;
        }`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.05, 0.55, air);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${SIGHT_GLSL}
        vec3 fallNormal = normalize(inverseTransformDirection(normal, viewMatrix) + vec3(vesselSlope(vGardenWorld.xy) + rings, 0.0));
        // Beside a wall its surface bends up: seen edge-on it still shows its near side.
        fallNormal = normalize(fallNormal + sight * max(0.0, 0.3 - dot(fallNormal, sight)));
        float thick = 0.05, dense = 1.5, milky = 6.0, ropes = 0.0, shift = 0.0;
        vec3 smear = vec3(0.0);
        normal = normalize((viewMatrix * vec4(fallNormal, 0.0)).xyz);`)
      .replace('#include <lights_physical_fragment>', SPECULAR_AA_GLSL)
      .replace('#include <transmission_fragment>', OPTICS_GLSL)
  }
  material.customProgramCacheKey = () => 'garden-vessel-water-v5'
  return { material, uniforms: own }
}
