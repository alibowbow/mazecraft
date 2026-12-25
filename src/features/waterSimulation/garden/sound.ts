import type { GardenLayout } from './layout'
import type { GardenState } from './simulation'
import { pointAlong, TIPPER_REST } from './mechanics'
import { GATE_STATE, SCOOP_STATE } from './simulation'
import { atRate, BANK_RATE, soundRecipes, TAKES, type LoopName, type SoundName, type Stereo, type StrikeName } from './soundBank'

/**
 * The garden's sound, driven by the same physics that moves the water:
 * running water swells with the discharge, falls splash in proportion to
 * the power they carry (ρ·g·Q·Δh), the shishi-odoshi knocks when its tube
 * strikes the stone, wheels thud as their floats take the water, rain
 * chains drip and a siphon gurgles as it catches. The sounds themselves are
 * worked out from bubbles and struck wood (soundBank.ts); nothing is
 * downloaded.
 */
/** Something heard once: how loud it reaches the listener (0–1), and from where (-1 left, 1 right). */
export interface Heard { level: number; pan: number }

export interface SoundFrame {
  /** 0–1 levels of the continuous layers. */
  stream: number
  splash: number
  /** Where most of the falling water is heard from. */
  splashPan: number
  gurgle: number
  /** Drips per second from rain chains. */
  drips: number
  /** Discrete events since the previous frame. */
  knocks: Heard[]
  ticks: Heard[]
  surges: Heard[]
  /** Struck wood, glaze and copper of a chain reaction: loudness and pitch (Hz). */
  chimes: (Heard & { pitch: number })[]
}

/** Five notes that sound well in any order, from C4. */
const note = (step: number) => 261.63 * 2 ** ([0, 2, 4, 7, 9][((step % 5) + 5) % 5] / 12 + Math.floor(step / 5))

/**
 * Where the viewer listens from: the point the view is centred on and the
 * height of the framed view (m). Sounds fade with their distance from the
 * middle of the view, and the whole garden quietens as the view pulls back.
 */
export interface Listener { x: number; y: number; z: number; span: number; /** Unit vector to the right of the picture. */ right?: readonly [number, number, number] }

/** Loudness of a source at (x, y, z) for this listener. */
export function hearing(listener: Listener | null, x: number, y: number, z: number): number {
  if (!listener) return 0.6
  const reach = Math.max(1, listener.span * 0.45)
  const d = Math.hypot(x - listener.x, y - listener.y, (z - listener.z) * 0.6)
  return presence(listener) / (1 + (d / reach) ** 2)
}

/** On which side of the picture a source is heard (-1 left, 1 right); never quite at one ear. */
export function side(listener: Listener | null, x: number, y: number, z: number): number {
  if (!listener?.right) return 0
  const across = (x - listener.x) * listener.right[0] + (y - listener.y) * listener.right[1] + (z - listener.z) * listener.right[2]
  return Math.max(-0.75, Math.min(0.75, across / (listener.span * 0.7)))
}

/** How close the whole view is: a wide view of the garden is quieter. */
export function presence(listener: Listener | null): number {
  return listener ? Math.min(1, Math.max(0.22, 6 / listener.span)) : 0.6
}

const RHO_G = 1000 * 9.81
const soft = (value: number) => 1 - Math.exp(-Math.max(0, value))

/** Reads a stream of garden states into sound levels and events. */
export class GardenSoundAnalyzer {
  private readonly tipped: boolean[]
  private readonly wheelTurns: number[]
  private readonly noriaTurns: number[]
  private readonly primed: boolean[]
  private readonly fallen: boolean[]
  private readonly tileAt: { x: number; y: number; z: number }[]
  private readonly swung: boolean[]
  private readonly gateOpen: boolean[]
  private time = 0

  constructor(private readonly layout: GardenLayout) {
    this.tipped = layout.tippers.map(() => false)
    this.wheelTurns = layout.wheels.map(() => NaN)
    this.noriaTurns = layout.lifts.map(() => NaN)
    this.primed = layout.siphons.map(() => false)
    this.tileAt = layout.tiles.flatMap(run => run.at.map(s => pointAlong(layout.edges[run.edge].path!, s)))
    this.fallen = this.tileAt.map(() => false)
    this.swung = layout.scoops.map(() => false)
    this.gateOpen = layout.gates.map(() => false)
  }

  frame(state: GardenState, listener: Listener | null = null): SoundFrame {
    const { layout } = this
    // Time runs backwards only when the garden is restarted: nothing has moved yet.
    if (state.time < this.time) {
      for (const flags of [this.tipped, this.primed, this.fallen, this.swung, this.gateOpen]) flags.fill(false)
      this.wheelTurns.fill(NaN); this.noriaTurns.fill(NaN)
    }
    this.time = state.time
    let flow = state.sourceRate, power = 0, sideways = 0, chainFlow = 0
    const hear = (x: number, y: number, z: number): Heard => ({ level: hearing(listener, x, y, z), pan: side(listener, x, y, z) })
    const falls = (watts: number, x: number, y: number, z: number) => {
      const { level, pan } = hear(x, y, z)
      power += watts * level; sideways += watts * level * pan
    }
    for (const edge of layout.edges) {
      const q = Math.abs(state.discharge[edge.index] ?? 0)
      flow += q
      if (edge.chain) { chainFlow += q; continue }
      // Water leaves over the crest and falls to the surface below; a
      // drowned sill only runs.
      const below = edge.b >= 0 ? Math.max(state.levels[edge.b] ?? 0, layout.pools[edge.b].floor) : edge.crest - 0.4
      const [x, y] = edge.points[0] ?? [0, 0]
      falls(RHO_G * q * Math.max(0, edge.crest - below), x, y, edge.crest)
    }
    // What the lifts carry up runs out of their pots again at the top.
    layout.lifts.forEach((lift, i) => falls(RHO_G * state.liftLoads[i] * 0.4, lift.center[0], lift.center[1], lift.hub + lift.radius))
    const knocks: Heard[] = [], ticks: Heard[] = [], surges: Heard[] = []
    state.tipperAngles.forEach((angle, i) => {
      // Tipped past level, then swung back onto its stop: the knock.
      const tipper = layout.tippers[i]
      if (angle < 0) this.tipped[i] = true
      else if (this.tipped[i] && angle > TIPPER_REST - 0.04) { this.tipped[i] = false; knocks.push(hear(tipper.pivot[0], tipper.pivot[1], tipper.pivotZ)) }
    })
    // A wooden knock each time a bucket passes the bottom (every other paddle).
    const count = (turns: number[], angles: Float32Array, buckets: number, at: (i: number) => [number, number, number]) => angles.forEach((angle, i) => {
      const position = Math.floor(angle / (Math.PI * 2 / buckets))
      if (Number.isFinite(turns[i]) && position !== turns[i]) ticks.push(hear(...at(i)))
      turns[i] = position
    })
    count(this.wheelTurns, state.wheelAngles, 6, i => [layout.wheels[i].center[0], layout.wheels[i].center[1], layout.wheels[i].z])
    count(this.noriaTurns, state.noriaAngles, 8, i => [layout.lifts[i].center[0], layout.lifts[i].center[1], layout.lifts[i].hub])
    let running = 0
    state.siphonPrimed.forEach((primed, i) => {
      const siphon = layout.siphons[i]
      const heard = hear(siphon.at[0], siphon.at[1], siphon.base + siphon.trigger)
      if (primed > 0.5 && !this.primed[i]) surges.push(heard)
      this.primed[i] = primed > 0.5
      running += primed * heard.level
    })
    const chimes = this.chain(state, listener)
    const near = presence(listener)
    return {
      stream: soft(flow / 0.06) * (0.35 + 0.65 * near),
      splash: soft(power / 250),
      splashPan: power > 0 ? sideways / power : 0,
      gurgle: Math.min(1, running),
      drips: Math.min(40, chainFlow * 900) * near,
      knocks, ticks, surges, chimes,
    }
  }

  /** The chain reaction plays itself: each domino a note of a rippling run, each pail a step down. */
  private chain(state: GardenState, listener: Listener | null): SoundFrame['chimes'] {
    const { layout } = this, chimes: SoundFrame['chimes'] = []
    this.tileAt.forEach(({ x, y, z }, i) => {
      const lean = state.tiles[i]
      if (!this.fallen[i] && lean > 0.9) {
        this.fallen[i] = true
        chimes.push({ level: 0.55 * hearing(listener, x, y, z), pan: side(listener, x, y, z), pitch: note(5 + 6 - Math.abs(i % 12 - 6)) })
      } else if (lean < 0.3) this.fallen[i] = false
    })
    layout.scoops.forEach((scoop, i) => {
      const angle = state.scoops[i * SCOOP_STATE], near = hearing(listener, scoop.at[0], scoop.at[1], scoop.z), pan = side(listener, scoop.at[0], scoop.at[1], scoop.z)
      if (scoop.kind === 'seesaw') {
        const side = angle > 0.3 ? true : angle < -0.3 ? false : this.swung[i]
        if (side !== this.swung[i]) chimes.push({ level: near, pan, pitch: note(-5) / (side ? 1 : 1.122) })
        this.swung[i] = side
      } else if (!this.swung[i] && angle > 1) {
        this.swung[i] = true
        chimes.push({ level: 0.8 * near, pan, pitch: note(3 - i % 5) })
      } else if (angle < 0.2) this.swung[i] = false
    })
    layout.gates.forEach((gate, i) => {
      const open = state.gates[i * GATE_STATE] > gate.travel * 0.5
      if (open !== this.gateOpen[i]) chimes.push({ level: 0.9 * hearing(listener, gate.at[0], gate.at[1], gate.crest), pan: side(listener, gate.at[0], gate.at[1], gate.crest), pitch: note(-8) })
      this.gateOpen[i] = open
    })
    return chimes
  }
}

interface Layer { gain: GainNode; pan: StereoPannerNode }

/** Plays a garden: continuous layers follow the physics, events are one-shots. */
export class GardenSound {
  private context: BaseAudioContext | null = null
  private master: GainNode | null = null
  /** Into the garden's own echo. */
  private echo: ConvolverNode | null = null
  /** Dulls the whole as the view pulls away, as air does. */
  private air: BiquadFilterNode | null = null
  private readonly bank = new Map<SoundName, AudioBuffer>()
  private readonly kept = new Set<SoundName>()
  private worker: Worker | null = null
  private readonly layers = new Map<LoopName, Layer>()
  private readonly lastTake: Record<StrikeName, number> = { bamboo: 0, timber: 0, drop: 0 }
  private analyzer: GardenSoundAnalyzer
  private enabled = false
  private active = false
  private volume = 0.5
  private dripDebt = 0
  private lastTick = 0
  private lastChime = 0
  private lastFrame = 0

  constructor(layout: GardenLayout) {
    this.analyzer = new GardenSoundAnalyzer(layout)
  }

  /** Must first be called from a user gesture (browsers gate audio). */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (enabled) this.start()
    this.applyMaster()
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume))
    this.applyMaster()
  }

  /** Running (not paused): continuous layers fade out when the garden stops. */
  setActive(active: boolean): void {
    this.active = active
    if (!active && this.context) for (const { gain } of this.layers.values()) gain.gain.setTargetAtTime(0, this.context.currentTime, 0.25)
  }

  private start(): void {
    if (typeof window === 'undefined') return
    if (!this.context) {
      const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Context) return
      this.connect(new Context())
      this.fillBank()
    }
    void (this.context as AudioContext).resume?.().catch(() => undefined)
  }

  /** Work out the sounds in a worker; where there is none, here, one at a time between frames. */
  private fillBank(): void {
    const recipes = soundRecipes(), here = () => {
      const recipe = recipes.shift()
      if (!recipe || !this.context) return
      if (!this.kept.has(recipe.name)) this.keep(recipe.name, recipe.make())
      setTimeout(here, 12)
    }
    try {
      const worker = this.worker = new Worker(new URL('./soundBank.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<{ name: SoundName; sides: Stereo } | null>) => {
        if (data && this.context) this.keep(data.name, data.sides)
        else { worker.terminate(); this.worker = null }
      }
      worker.onerror = event => { event.preventDefault(); worker.terminate(); this.worker = null; here() }
    } catch { here() }
  }

  /** Everything passes the air, then a gentle compressor that keeps a splash and a knock from clipping. */
  private connect(context: BaseAudioContext): void {
    this.context = context
    this.master = context.createGain()
    this.master.gain.value = 0
    this.air = context.createBiquadFilter()
    this.air.type = 'lowpass'; this.air.frequency.value = 9000; this.air.Q.value = 0.5
    const limiter = context.createDynamicsCompressor()
    limiter.threshold.value = -12; limiter.knee.value = 12; limiter.ratio.value = 5; limiter.attack.value = 0.004; limiter.release.value = 0.2
    this.echo = context.createConvolver()
    const back = context.createGain()
    back.gain.value = 0.55
    this.echo.connect(back).connect(this.master)
    this.master.connect(this.air).connect(limiter).connect(context.destination)
  }

  /** Add a sound to the bank; a loop starts at once, silent until the water runs. */
  private keep(name: SoundName, made: Stereo): void {
    this.kept.add(name)
    // An echo must come at the device's own rate; everything else is converted as it plays.
    const context = this.context!, rate = name === 'space' ? context.sampleRate : BANK_RATE, sides = made.map(side => atRate(side, rate))
    const buffer = context.createBuffer(2, sides[0].length, rate)
    sides.forEach((side, k) => buffer.getChannelData(k).set(side))
    if (name === 'space') { this.echo!.buffer = buffer; return }
    this.bank.set(name, buffer)
    if (name !== 'brook' && name !== 'fall' && name !== 'gurgle') return
    const source = context.createBufferSource(), gain = context.createGain(), pan = context.createStereoPanner()
    source.buffer = buffer; source.loop = true
    gain.gain.value = 0
    source.connect(gain).connect(pan)
    this.send(pan, 0.16)
    source.start()
    this.layers.set(name, { gain, pan })
  }

  private send(node: AudioNode, wet: number): void {
    node.connect(this.master!)
    const send = this.context!.createGain()
    send.gain.value = wet
    node.connect(send).connect(this.echo!)
  }

  private applyMaster(): void {
    if (!this.context || !this.master) return
    this.master.gain.setTargetAtTime(this.enabled ? this.volume : 0, this.context.currentTime, 0.15)
  }

  update(state: GardenState, listener: Listener | null = null): void {
    const frame = this.analyzer.frame(state, listener)
    const context = this.context
    if (!context || !this.enabled || !this.active || context.state !== 'running') return
    this.play(frame, presence(listener))
  }

  private play(frame: SoundFrame, near: number): void {
    const now = this.context!.currentTime, dt = Math.min(0.25, this.lastFrame ? now - this.lastFrame : 0)
    this.lastFrame = now
    const set = (name: LoopName, value: number, pan = 0) => {
      const layer = this.layers.get(name)
      if (!layer) return
      layer.gain.gain.setTargetAtTime(value, now, 0.3); layer.pan.pan.setTargetAtTime(pan, now, 0.4)
    }
    this.air!.frequency.setTargetAtTime(3200 + 7800 * near, now, 0.5)
    set('brook', 0.16 * frame.stream)
    set('fall', 0.15 * frame.splash, frame.splashPan * 0.8)
    set('gurgle', 0.3 * frame.gurgle)
    frame.knocks.slice(0, 2).forEach((heard, k) => { if (heard.level > 0.02) this.strike('bamboo', now + k * 0.05, 0.5, heard, 0.4) })
    // Wheels: at most a few thuds a second, so a fast wheel rumbles instead of rattling.
    for (const heard of frame.ticks) {
      if (heard.level < 0.03 || now - this.lastTick < 0.2) continue
      this.lastTick = now
      this.strike('timber', now + Math.random() * 0.04, 0.1 + Math.random() * 0.05, heard, 0.25)
    }
    // The chain's notes, never closer than a brisk run however fast time goes.
    for (const chime of frame.chimes) {
      if (chime.level < 0.03) continue
      const at = Math.max(now, this.lastChime + 0.07)
      if (at > now + 0.25) break
      this.lastChime = at
      this.chime(at, chime)
    }
    const surge = frame.surges.reduce<Heard | null>((loudest, heard) => loudest && loudest.level >= heard.level ? loudest : heard, null)
    if (surge && surge.level > 0.02) this.surge(now, surge)
    this.dripDebt += Math.min(9, frame.drips) * dt
    while (this.dripDebt >= 1) { this.dripDebt--; this.strike('drop', now + Math.random() * dt, 0.05 + Math.random() * 0.07, { level: 1, pan: Math.random() * 0.8 - 0.4 }, 0.5) }
  }

  /** One blow or drop out of the bank: another take than last time, a shade higher or lower. */
  private strike(name: StrikeName, at: number, loud: number, { level, pan }: Heard, wet: number): void {
    const take = this.lastTake[name] = (this.lastTake[name] + 1 + Math.floor(Math.random() * (TAKES[name] - 1))) % TAKES[name]
    const buffer = this.bank.get(`${name}${take}`)
    if (!buffer) return
    const context = this.context!, source = context.createBufferSource(), gain = context.createGain(), place = context.createStereoPanner()
    source.buffer = buffer; source.playbackRate.value = 0.94 + Math.random() * 0.12
    gain.gain.value = loud * level; place.pan.value = pan
    source.connect(gain).connect(place)
    this.send(place, wet)
    source.start(at)
  }

  /**
   * A soft mallet on glazed tile or copper: a round tone with the overtones
   * of a tuned bar, the higher the sooner gone, ringing on in the garden.
   */
  private chime(at: number, { level, pitch, pan }: SoundFrame['chimes'][number]): void {
    const context = this.context!, out = context.createGain(), place = context.createStereoPanner()
    out.gain.value = 0.13 * level; place.pan.value = pan
    out.connect(place)
    this.send(place, 0.5)
    for (const [ratio, share, decay] of [[1, 1, 0.75], [1.003, 0.35, 0.6], [3.93, 0.16, 0.16], [9.4, 0.045, 0.05]] as const) {
      if (pitch * ratio > 9000) continue
      const tone = context.createOscillator(), gain = context.createGain()
      tone.frequency.value = pitch * ratio
      gain.gain.setValueAtTime(0, at)
      gain.gain.linearRampToValueAtTime(share, at + 0.003)
      gain.gain.exponentialRampToValueAtTime(0.0008, at + decay)
      tone.connect(gain).connect(out)
      tone.start(at); tone.stop(at + decay + 0.02)
    }
  }

  /** The siphon catching: a rush of water that swells and draws away. */
  private surge(at: number, { level, pan }: Heard): void {
    const buffer = this.bank.get('fall')
    if (!buffer) return
    const context = this.context!, source = context.createBufferSource(), gain = context.createGain(), place = context.createStereoPanner(), tone = context.createBiquadFilter()
    source.buffer = buffer; source.playbackRate.value = 0.7
    tone.type = 'lowpass'; tone.frequency.setValueAtTime(500, at); tone.frequency.linearRampToValueAtTime(2200, at + 0.35); tone.frequency.linearRampToValueAtTime(600, at + 1.8)
    gain.gain.setValueAtTime(0, at)
    gain.gain.linearRampToValueAtTime(0.45 * level, at + 0.3)
    gain.gain.exponentialRampToValueAtTime(0.001, at + 1.9)
    place.pan.value = pan
    source.connect(tone).connect(gain).connect(place)
    this.send(place, 0.3)
    source.start(at, Math.random() * 3); source.stop(at + 2)
  }

  dispose(): void {
    const context = this.context as AudioContext | null
    this.worker?.terminate(); this.worker = null
    this.context = null; this.layers.clear(); this.bank.clear()
    void context?.close?.().catch(() => undefined)
  }
}
