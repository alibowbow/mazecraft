import * as THREE from 'three'

export interface SkyOptions {
  /** World-space direction towards the sun (z up). */
  sun: readonly [number, number, number]
  /** Linear sun tint. */
  sunColor: THREE.Color
  /** Relative warmth of the horizon, 0 cool → 1 golden. */
  warmth: number
  /** Cloud and haze, 0 a clear blue sky → 1 a bright overcast one. */
  haze?: number
}

const smooth = (edge0: number, edge1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

/**
 * A linear HDR sky over a garden: deep blue overhead, bright haze low down,
 * sunlit banks of cloud for the glaze and the water to mirror, a soft line of
 * trees and warm ground below that gives back a little of the sun. Generated
 * in memory; no image download.
 */
export function createGardenSky(renderer: THREE.WebGLRenderer, options: SkyOptions): THREE.WebGLRenderTarget {
  // Half floats: many phones cannot filter 32-bit ones, and would see a black sky.
  const width = 512, height = 256, pixels = new Uint16Array(width * height * 4), half = THREE.DataUtils.toHalfFloat
  const sun = new THREE.Vector3(...options.sun).normalize(), haze = options.haze ?? 0.45, { warmth } = options
  const direction = new THREE.Vector3()
  // Radiances are balanced against the key light so that open shade keeps
  // about a third of full sunlight and stays cooler than it.
  const zenith = new THREE.Color(0.17, 0.32, 0.66).lerp(new THREE.Color(0.24, 0.34, 0.58), warmth).lerp(new THREE.Color(0.86, 0.9, 0.96), smooth(0.6, 1, haze) * 0.75)
  const horizon = new THREE.Color(0.78, 0.88, 1.0).lerp(new THREE.Color(1.15, 0.82, 0.56), warmth).lerp(new THREE.Color(0.92, 0.94, 0.97), smooth(0.6, 1, haze) * (1 - warmth))
  const cloudLit = new THREE.Color(1.55, 1.48, 1.38).lerp(new THREE.Color(1.9, 1.3, 0.85), warmth)
  const cloudShade = new THREE.Color(0.62, 0.68, 0.78).lerp(new THREE.Color(0.72, 0.58, 0.56), warmth)
  const ground = new THREE.Color(0.36, 0.32, 0.24).lerp(new THREE.Color(0.42, 0.3, 0.19), warmth)
  const foliage = new THREE.Color(0.1, 0.13, 0.07)
  const color = new THREE.Color(), cloud = new THREE.Color()
  const billows = [latticeNoise(6, 6, 31), latticeNoise(13, 13, 32), latticeNoise(29, 29, 33), latticeNoise(61, 61, 34)]
  const sunAzimuth = Math.atan2(sun.y, sun.x)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const latitude = ((y + 0.5) / height - 0.5) * Math.PI
    const longitude = ((x + 0.5) / width - 0.5) * Math.PI * 2
    // Three's equirect lookup puts its "up" in texel latitude; the world is z-up,
    // so evaluate the radiance for the world direction that samples this texel.
    direction.set(Math.cos(latitude) * Math.cos(longitude), Math.sin(latitude), Math.cos(latitude) * Math.sin(longitude))
    const up = direction.z
    const azimuth = Math.atan2(direction.y, direction.x)
    const toSun = Math.max(0, direction.dot(sun))
    if (up >= 0) {
      color.copy(horizon).lerp(zenith, smooth(-0.05, 0.85, up) ** 0.7)
      // Clouds lie on a plane overhead, so they bank up towards the horizon.
      const reach = 1 / (up + 0.32), cx = direction.x * reach * 0.19 + 0.31, cy = direction.y * reach * 0.19 + 0.17
      const billow = billows[0](cx, cy) * 0.5 + billows[1](cx, cy) * 0.27 + billows[2](cx, cy) * 0.15 + billows[3](cx, cy) * 0.08
      const cover = smooth(0.62 - haze * 0.24, 0.84 - haze * 0.24, billow) * (0.55 + 0.45 * smooth(0.02, 0.25, up))
      // Lit where they face the sun, grey where they are thick.
      const thick = smooth(0.6 - haze * 0.2, 0.95 - haze * 0.2, billow)
      cloud.copy(cloudLit).lerp(cloudShade, thick * 0.62 * (1 - 0.6 * toSun ** 3))
      color.lerp(cloud, cover * 0.86)
      const canopy = 0.075 + 0.045 * Math.sin(azimuth * 3 + 1.3) + 0.03 * Math.sin(azimuth * 7 + 0.4) + 0.012 * Math.sin(azimuth * 19)
      color.lerp(foliage, (1 - smooth(canopy - 0.05, canopy + 0.03, up)) * 0.72 * smooth(-0.7, 0.3, Math.sin(azimuth * 1.7 + 2.1)))
    } else {
      // Sunlit ground throws a gentle warm light back up.
      color.copy(ground).lerp(horizon, (1 - smooth(-0.12, 0, up)) * 0.3)
    }
    // One tall, softly edged bank of light beside the sun: the long highlight
    // that lets glossy glaze show its curves.
    const across = Math.atan2(Math.sin(azimuth - sunAzimuth - 0.75), Math.cos(azimuth - sunAzimuth - 0.75))
    const window = Math.exp(-((across / 0.34) ** 4) - ((up - 0.36) / 0.2) ** 4) * (1.5 - 0.6 * haze)
    const glow = toSun ** 18 * 0.3 * (1 + warmth) + toSun ** 300 * 4 + toSun ** 2500 * 26 * (1 - 0.8 * smooth(0.7, 1, haze))
    const index = (y * width + x) * 4
    pixels[index] = half(color.r + options.sunColor.r * glow + window)
    pixels[index + 1] = half(color.g + options.sunColor.g * glow + window * 0.97)
    pixels[index + 2] = half(color.b + options.sunColor.b * glow + window * 0.93)
    pixels[index + 3] = half(1)
  }
  const hdr = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.HalfFloatType)
  hdr.colorSpace = THREE.LinearSRGBColorSpace
  hdr.mapping = THREE.EquirectangularReflectionMapping
  hdr.minFilter = hdr.magFilter = THREE.LinearFilter
  hdr.needsUpdate = true
  const generator = new THREE.PMREMGenerator(renderer)
  const environment = generator.fromEquirectangular(hdr)
  generator.dispose(); hdr.dispose()
  environment.texture.name = 'garden-courtyard-sky'
  return environment
}

function fract(value: number) { return value - Math.floor(value) }

/** Seamless ripple normal map from a sum of periodic wave trains. */
export function createRippleNormals(seed: number, size = 256, waves = 14, sharpness = 4.2): THREE.DataTexture {
  const height = new Float32Array(size * size)
  let state = seed
  const random = () => fract(Math.sin(state++ * 127.1 + seed * 31.7) * 43758.5453)
  const trains = Array.from({ length: waves }, () => {
    let kx = Math.round(random() * 14) - 7, ky = Math.round(random() * 14) - 7
    if (!kx && !ky) kx = 3
    return { kx, ky, phase: random() * Math.PI * 2, amplitude: (0.6 + random() * 0.4) / Math.max(2, Math.hypot(kx, ky)) }
  })
  const tau = Math.PI * 2
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size, v = y / size
    const wu = u + Math.sin(v * tau + seed) * 0.035, wv = v + Math.sin(u * tau * 2 + seed * 0.7) * 0.04
    let value = 0
    for (const wave of trains) {
      // Sharpened crests: narrow bright ridges and broad troughs, like real ripples.
      const s = Math.sin((wu * wave.kx + wv * wave.ky) * tau + wave.phase)
      value += (1 - Math.pow(1 - (s * 0.5 + 0.5), 1.6)) * wave.amplitude
    }
    height[y * size + x] = value
  }
  const data = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (height[y * size + (x + 1) % size] - height[y * size + (x + size - 1) % size]) * sharpness
    const dy = (height[((y + 1) % size) * size + x] - height[((y + size - 1) % size) * size + x]) * sharpness
    const length = Math.hypot(dx, dy, 1), index = (y * size + x) * 4
    data[index] = Math.round((0.5 - dx / length * 0.5) * 255)
    data[index + 1] = Math.round((0.5 - dy / length * 0.5) * 255)
    data[index + 2] = Math.round((0.5 + 0.5 / length) * 255)
    // Alpha: a tileable foam/streak noise sharing the same period.
    const n = height[y * size + x]
    data[index + 3] = Math.round(Math.min(1, Math.max(0, n * 0.9 + 0.35)) * 255)
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = true
  texture.anisotropy = 4
  texture.needsUpdate = true
  texture.name = `garden-ripples-${seed}`
  return texture
}

/** Seamless lattice noise in 0–1 with `cells` periods along each axis. */
function latticeNoise(cellsX: number, cellsY: number, seed: number): (u: number, v: number) => number {
  const values = new Float32Array(cellsX * cellsY)
  for (let i = 0; i < values.length; i++) values[i] = fract(Math.sin(i * 78.233 + seed * 37.719 + 1.3) * 43758.5453)
  return (u, v) => {
    const x = fract(u) * cellsX, y = fract(v) * cellsY, i = Math.floor(x), j = Math.floor(y)
    const fx = x - i, fy = y - j, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy)
    const at = (a: number, b: number) => values[(b % cellsY) * cellsX + a % cellsX]
    return (at(i, j) * (1 - sx) + at(i + 1, j) * sx) * (1 - sy) + (at(i, j + 1) * (1 - sx) + at(i + 1, j + 1) * sx) * sy
  }
}

/** Seamless cell pattern: distances to the nearest and second nearest of n × n jittered points, in cells. */
function cellPattern(n: number, seed: number): (u: number, v: number) => [number, number] {
  const jitter = (i: number, j: number, k: number) => fract(Math.sin(((i % n + n) % n) * 127.1 + ((j % n + n) % n) * 311.7 + seed * 17.3 + k * 74.7) * 43758.5453)
  return (u, v) => {
    const x = u * n, y = v * n, i = Math.floor(x), j = Math.floor(y)
    let first = 9, second = 9
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const d = Math.hypot(i + di + jitter(i + di, j + dj, 0) - x, j + dj + jitter(i + di, j + dj, 1) - y)
      if (d < first) { second = first; first = d } else if (d < second) second = d
    }
    return [first, second]
  }
}

/**
 * Broken water in four seamless layers: R the lace foam drifts in (bright
 * films between bubbles, thicker here and thinner there), G the strands of a
 * falling sheet (fine across u, long along v), B small bubbles, A soft clouds.
 */
export function createFoamTexture(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4)
  const large = cellPattern(9, 3), small = cellPattern(23, 8), tiny = cellPattern(40, 5)
  const cloud = latticeNoise(5, 5, 2), cloudFine = latticeNoise(13, 13, 9), warp = latticeNoise(7, 7, 21)
  const rope = latticeNoise(24, 5, 4), thread = latticeNoise(61, 9, 6), gust = latticeNoise(6, 4, 12)
  const byte = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size, v = y / size, index = (y * size + x) * 4
    const bend = (warp(u, v) - 0.5) * 0.09, wu = u + bend, wv = v + (warp(v + 0.37, u) - 0.5) * 0.09
    const [a1, a2] = large(wu, wv), [b1, b2] = small(wu, wv), [c1] = tiny(u, v)
    const clouds = cloud(u, v) * 0.6 + cloudFine(u, v) * 0.4
    const films = Math.exp(-(a2 - a1) * 7) * 0.62 + Math.exp(-(b2 - b1) * 5) * 0.38
    data[index] = byte(films * (0.55 + clouds * 0.8))
    data[index + 1] = byte((rope(u + (warp(u, v) - 0.5) * 0.03, v) * 0.55 + thread(u, v) * 0.3 + gust(u, v) * 0.3 - 0.08) * 1.05)
    data[index + 2] = byte(1.15 - c1 * 1.7)
    data[index + 3] = byte(clouds)
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = true
  texture.anisotropy = 4
  texture.needsUpdate = true
  texture.name = 'garden-foam'
  return texture
}
