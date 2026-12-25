/**
 * The garden's sounds, worked out sample by sample before they are played.
 *
 * What the ear knows as water is not the water but the air it traps: every
 * bubble rings at a pitch set by its size (Minnaert) and dies away within
 * some hundredths of a second, rising as it nears the surface. A brook, a
 * fall and a siphon differ in how large their bubbles are, how many there
 * are and how they crowd together. Wood and bamboo are struck bodies: a few
 * modes of their own, set ringing by a short blow.
 */
export type Stereo = [Float32Array, Float32Array]

export const BANK_RATE = 32000
const TAU = Math.PI * 2

/** Small seeded generator: the same garden sounds the same, and tests can tell. */
export function dice(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The same sound at another sample rate. */
export function atRate(side: Float32Array, rate: number): Float32Array {
  if (rate === BANK_RATE) return side
  const out = new Float32Array(Math.floor(side.length * rate / BANK_RATE)), step = BANK_RATE / rate
  for (let i = 0; i < out.length; i++) {
    const at = i * step, k = Math.floor(at), next = side[Math.min(k + 1, side.length - 1)]
    out[i] = side[k] + (next - side[k]) * (at - k)
  }
  return out
}

const silence = (seconds: number): Stereo => [new Float32Array(Math.round(seconds * BANK_RATE)), new Float32Array(Math.round(seconds * BANK_RATE))]

/** Pitch (Hz) and decay (1/s) of an air bubble of this radius (m) in water. */
export const bubblePitch = (radius: number) => 3.26 / radius
export const bubbleDecay = (radius: number) => 0.13 / radius + 0.0072 * radius ** -1.5

/** Ring one bubble into `out`, wrapping past its end, so that a loop has no seam. */
export function addBubble([left, right]: Stereo, at: number, radius: number, level: number, pan: number, rise = 0.1): void {
  const length = left.length, decay = bubbleDecay(radius), pitch = bubblePitch(radius), climb = rise * decay
  const start = Math.round(at * BANK_RATE), count = Math.min(length, Math.round(6 / decay * BANK_RATE)), fade = Math.exp(-decay / BANK_RATE)
  const angle = (pan + 1) * Math.PI / 4, l = level * Math.cos(angle), r = level * Math.sin(angle)
  const soft = Math.max(1, BANK_RATE * 0.0006)
  let phase = 0, loud = 1
  for (let i = 0; i < count; i++) {
    phase += TAU * pitch * (1 + climb * i / BANK_RATE) / BANK_RATE
    loud *= fade
    const value = Math.sin(phase) * loud * Math.min(1, i / soft), k = (start + i) % length
    left[k] += value * l; right[k] += value * r
  }
}

/** Noise falling 3 dB an octave, between two corner frequencies. */
function pink(length: number, low: number, high: number, random: () => number): Float32Array {
  const out = new Float32Array(length), a = 1 - Math.exp(-TAU * high / BANK_RATE), b = 1 - Math.exp(-TAU * low / BANK_RATE)
  let b0 = 0, b1 = 0, b2 = 0, one = 0, two = 0, under = 0, base = 0
  for (let i = 0; i < length; i++) {
    const white = random() * 2 - 1
    b0 = 0.99765 * b0 + white * 0.099046; b1 = 0.963 * b1 + white * 0.2965164; b2 = 0.57 * b2 + white * 1.0526913
    one += (b0 + b1 + b2 + white * 0.1848 - one) * a; two += (one - two) * a
    under += (two - under) * b; base += (two - under - base) * b
    out[i] = (two - under - base) * 0.2
  }
  return out
}

/** Slow uneven swell around 1, the same at both ends of a loop. */
function swell(random: () => number, seconds: number, depth: number, fastest: number): (t: number) => number {
  const waves = Array.from({ length: 7 }, (_, k) => ({ turns: Math.max(1, Math.round((k + 0.5 + random()) / 7 * fastest * seconds)), phase: random() * TAU }))
  return t => 1 + depth * waves.reduce((sum, { turns, phase }) => sum + Math.sin(TAU * turns * t / seconds + phase), 0) / 2.6
}

/** A bed of noise to loop: its tail runs over into its beginning. */
function addBed(out: Stereo, level: number, low: number, high: number, random: () => number, depth: number, fastest: number): void {
  const length = out[0].length, over = Math.round(BANK_RATE * 0.4)
  for (const side of out) {
    const noise = pink(length + over, low, high, random), loud = swell(random, length / BANK_RATE, depth, fastest)
    let now = 1
    for (let i = 0; i < length; i++) {
      if (i % 64 === 0) now = Math.max(0, loud(i / BANK_RATE))
      const mix = i < over ? i / over : 1
      side[i] += level * now * (mix === 1 ? noise[i] : noise[i] * Math.sqrt(mix) + noise[length + i] * Math.sqrt(1 - mix))
    }
  }
}

/** Bring a sound to an even loudness (RMS), whatever it was built from. */
function levelTo(out: Stereo, rms: number): Stereo {
  let sum = 0
  for (const side of out) for (let i = 0; i < side.length; i++) sum += side[i] * side[i]
  const gain = rms / Math.sqrt(sum / (2 * out[0].length) || 1)
  for (const side of out) for (let i = 0; i < side.length; i++) side[i] *= gain
  return out
}

/** Water running over stone: a few places that babble, each to itself, over a hush. */
function brook(random: () => number): Stereo {
  const seconds = 11, out = silence(seconds)
  addBed(out, 0.24, 260, 2600, random, 0.3, 0.5)
  for (let spot = 0; spot < 7; spot++) {
    const pan = (spot / 6 * 2 - 1) * 0.85, size = 0.0013 + 0.0034 * random() ** 1.3, busy = swell(random, seconds, 0.75, 1.6), rate = 13 + random() * 9
    for (let t = random() * 0.1; t < seconds; t += -Math.log(1 - random()) / rate) {
      const crowd = Math.max(0, busy(t))
      if (random() > crowd) continue
      // Mostly small talk, now and then a round one.
      const radius = size * Math.exp((random() + random() - 1) * 0.75), loud = (0.12 + random() ** 4) * (radius / 0.003) ** 0.4
      addBubble(out, t, radius, 0.5 * loud, Math.max(-1, Math.min(1, pan + (random() - 0.5) * 0.3)), 0.04 + random() * 0.14)
    }
  }
  return levelTo(out, 0.1)
}

/** Water dropping into water: a crowd of small bubbles under a fine, uneven spray. */
function fall(random: () => number): Stereo {
  const seconds = 7, out = silence(seconds), crowd = swell(random, seconds, 0.4, 7)
  addBed(out, 0.34, 420, 3400, random, 0.32, 9)
  for (let t = 0; t < seconds; t += -Math.log(1 - random()) / 210) {
    if (random() * 1.5 > crowd(t)) continue
    const radius = 0.0011 + 0.0034 * random() ** 2.2
    addBubble(out, t, radius, 0.34 * (0.2 + random() ** 3) * (radius / 0.002) ** 0.35, (random() + random() - 1) * 0.8, random() * 0.1)
  }
  return levelTo(out, 0.1)
}

/** Air chasing water down a pipe: gulps, each a large bubble with small ones after it. */
function gurgle(random: () => number): Stereo {
  const seconds = 5, out = silence(seconds)
  addBed(out, 0.05, 160, 700, random, 0.5, 4)
  for (let t = 0; t < seconds; t += 0.09 + random() * 0.17) {
    const radius = 0.0065 + random() * 0.006
    addBubble(out, t, radius, 0.8 + random() * 0.5, (random() - 0.5) * 0.4, 0.25 + random() * 0.2)
    for (let k = 0; k < 3; k++) addBubble(out, t + 0.02 + random() * 0.07, radius * (0.3 + random() * 0.35), 0.25, (random() - 0.5) * 0.8, 0.15)
  }
  return levelTo(out, 0.1)
}

/** Modes of a struck body: pitch (Hz), share, and seconds to fade by 1/e. */
type Mode = readonly [number, number, number]

/** A body struck once: its modes, and the short dull noise of the blow. */
function struck(seconds: number, modes: readonly Mode[], blow: number, dull: number, random: () => number): Stereo {
  const out = silence(seconds), [left, right] = out, noise = pink(left.length, 120, dull, random)
  for (const [pitch, share, fade] of modes) {
    const own = pitch * (1 + (random() - 0.5) * 0.05), loud = share * (0.8 + random() * 0.4), shift = random() * 0.5
    for (let i = 0; i < left.length; i++) {
      const t = i / BANK_RATE, value = loud * Math.exp(-t / fade) * Math.min(1, t / 0.0008)
      left[i] += value * Math.sin(TAU * own * t); right[i] += value * Math.sin(TAU * own * 1.0015 * t + shift)
    }
  }
  for (let i = 0; i < left.length; i++) {
    const t = i / BANK_RATE, value = noise[i] * blow * Math.exp(-t / 0.006) * Math.min(1, t / 0.0004)
    left[i] += value; right[i] += value
  }
  return peakTo(out, 0.8)
}

function peakTo(out: Stereo, peak: number): Stereo {
  let top = 1e-6
  for (const side of out) for (let i = 0; i < side.length; i++) top = Math.max(top, Math.abs(side[i]))
  for (const side of out) for (let i = 0; i < side.length; i++) side[i] *= peak / top
  return out
}

/** A hollow length of bamboo coming down on stone. */
const bamboo = (random: () => number) => struck(0.45, [[236, 0.55, 0.055], [545, 1, 0.06], [1180, 0.5, 0.032], [2240, 0.22, 0.016], [3650, 0.08, 0.008]], 5, 3800, random)

/** A wet wooden wheel taking the weight of its next float: a thud and a slop. */
function timber(random: () => number): Stereo {
  const out = struck(0.5, [[88, 1, 0.075], [171, 0.5, 0.05], [372, 0.2, 0.028]], 2.2, 900, random)
  for (let k = 0; k < 5; k++) addBubble(out, 0.05 + random() * 0.16, 0.0035 + random() * 0.005, 0.12, random() - 0.5, 0.12)
  return peakTo(out, 0.8)
}

/** One drop: a tick on the surface, then the bubble it pulls under. */
function drop(random: () => number): Stereo {
  const out = silence(0.22), radius = 0.0016 + random() * 0.0016
  addBubble(out, 0.001, 0.0008, 0.12, 0, 0)
  addBubble(out, 0.014 + random() * 0.012, radius, 0.9, 0, 0.12 + random() * 0.12)
  return peakTo(out, 0.7)
}

/** The answer of a walled garden: a few near walls, then a short soft tail that dulls as it dies. */
function space(random: () => number): Stereo {
  const out = silence(1.5)
  for (const side of out) {
    for (let k = 0; k < 9; k++) side[Math.round((0.009 + 0.075 * random() ** 1.3) * BANK_RATE)] += (random() < 0.5 ? -1 : 1) * (0.5 - k * 0.035)
    let low = 0
    for (let i = Math.round(0.02 * BANK_RATE); i < side.length; i++) {
      const t = i / BANK_RATE
      low += (random() * 2 - 1 - low) * (0.5 * Math.exp(-t / 0.35) + 0.06)
      side[i] += low * 0.42 * Math.exp(-t / 0.24) * Math.min(1, (t - 0.02) / 0.03)
    }
    side[side.length - 1] = 0
  }
  return out
}

export type LoopName = 'brook' | 'fall' | 'gurgle'
export type StrikeName = 'bamboo' | 'timber' | 'drop'
export type SoundName = LoopName | 'space' | `${StrikeName}${number}`
/** How many of each blow there are: no two in a row should be the same. */
export const TAKES: Record<StrikeName, number> = { bamboo: 4, timber: 5, drop: 6 }

/** Every sound with how to make it, in the order they are wanted. */
export function soundRecipes(): { name: SoundName; make: () => Stereo }[] {
  const takes = (name: StrikeName, make: (random: () => number) => Stereo, seed: number) =>
    Array.from({ length: TAKES[name] }, (_, k) => ({ name: `${name}${k}` as SoundName, make: () => make(dice(seed + k)) }))
  return [
    { name: 'space', make: () => space(dice(11)) }, { name: 'fall', make: () => fall(dice(23)) }, { name: 'brook', make: () => brook(dice(37)) },
    ...takes('bamboo', bamboo, 100), ...takes('drop', drop, 200), ...takes('timber', timber, 300),
    { name: 'gurgle', make: () => gurgle(dice(53)) },
  ]
}
