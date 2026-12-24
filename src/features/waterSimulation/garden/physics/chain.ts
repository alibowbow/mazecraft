import { G, OVERFALL, RHO } from './shallowWater'
import type { OpenChannel } from './channel'

/**
 * The machinery of a water chain reaction. Nothing here runs on a timetable:
 *
 * - a scoop is a hinged vessel that tips when the water in it outweighs its
 *   tail (a pail), or when the water in one of its two trays has crept past
 *   the pivot (a seesaw);
 * - a gate is a sluice blade on a rope over a pulley, hauled up by a bucket
 *   once enough water has spilled over the blade into it, and let down again
 *   as the bucket leaks;
 * - tiles are hinged dominoes standing in a channel, pushed over by the
 *   current and by each other, that swing upright when the current has gone.
 *
 * All three are integrated from torque or force balances with the water's
 * own weight, at the garden's tick.
 */

type Point = readonly [number, number]

// ---------------------------------------------------------------------------
// Water in a tilted vessel

/** What stands below a level in a convex section: area and its centroid. */
interface Wetted { area: number; x: number; z: number }

/** Part of the convex polygon (xs, zs) below `level`, by clipping and the shoelace formula. */
function wetted(xs: Float64Array, zs: Float64Array, level: number, out: Wetted): void {
  const n = xs.length
  let area = 0, mx = 0, mz = 0
  // Areas are summed from the first point under water, which keeps them well conditioned.
  let ox = 0, oz = 0, started = false, px = 0, pz = 0
  const visit = (x: number, z: number) => {
    if (!started) { ox = x; oz = z; started = true } else {
      const cross = (px - ox) * (z - oz) - (x - ox) * (pz - oz)
      area += cross; mx += cross * (px + x + ox); mz += cross * (pz + z + oz)
    }
    px = x; pz = z
  }
  for (let i = 0; i < n; i++) {
    const j = i + 1 < n ? i + 1 : 0
    const inside = zs[i] <= level, next = zs[j] <= level
    if (inside) visit(xs[i], zs[i])
    if (inside !== next) visit(xs[i] + (xs[j] - xs[i]) * (level - zs[i]) / (zs[j] - zs[i]), level)
  }
  if (Math.abs(area) < 1e-12) { out.area = 0; out.x = started ? ox : 0; out.z = started ? oz : level; return }
  out.x = mx / (3 * area); out.z = mz / (3 * area); out.area = Math.abs(area) / 2
}

/** One water-holding compartment of a scoop: a convex section, lip to lip round its bottom. */
export class Tray {
  volume = 0
  /** Level of the water's surface relative to the pivot, as the vessel hangs now. */
  level = 0
  /** Lips relative to the pivot (first and last point of the section): x, z. */
  readonly lips = new Float64Array(4)
  /** Volume that left over the first and the last lip in the last step (m³). */
  readonly poured = new Float64Array(2)
  /** Speed at which it left (m/s). */
  pourSpeed = 0
  private readonly xs: Float64Array
  private readonly zs: Float64Array
  private readonly wet: Wetted = { area: 0, x: 0, z: 0 }

  constructor(readonly section: readonly Point[], readonly width: number) {
    this.xs = new Float64Array(section.length); this.zs = new Float64Array(section.length)
  }

  /** Turn the section to `angle` (positive lowers the +x side). */
  turn(angle: number): void {
    const cos = Math.cos(angle), sin = Math.sin(angle), { section, xs, zs, lips } = this
    for (let i = 0; i < section.length; i++) {
      xs[i] = section[i][0] * cos + section[i][1] * sin
      zs[i] = section[i][1] * cos - section[i][0] * sin
    }
    const last = section.length - 1
    lips[0] = xs[0]; lips[1] = zs[0]; lips[2] = xs[last]; lips[3] = zs[last]
  }

  /** Find the level surface of the water inside; returns where its weight acts. */
  settle(): Wetted {
    const { xs, zs, wet } = this, wanted = this.volume / this.width
    let low = Infinity, high = -Infinity
    for (let i = 0; i < zs.length; i++) { low = Math.min(low, zs[i]); high = Math.max(high, zs[i]) }
    if (wanted <= 0) { this.level = low; wet.area = 0; wet.x = 0; wet.z = low; return wet }
    let a = low, b = high, level = this.level > low && this.level < high ? this.level : (low + high) / 2
    wetted(xs, zs, high, wet)
    if (wanted >= wet.area) { this.level = high; return wet }
    for (let n = 0; n < 40 && b - a > 1e-7; n++) {
      wetted(xs, zs, level, wet)
      const excess = wet.area - wanted
      if (Math.abs(excess) < 1e-9) break
      if (excess > 0) b = level; else a = level
      // Secant step on the surface's width, kept inside the bracket.
      const probe = 1e-4, before = wet.area
      wetted(xs, zs, level + probe, wet)
      const next = level - excess * probe / Math.max(1e-9, wet.area - before)
      level = next > a && next < b ? next : (a + b) / 2
    }
    wetted(xs, zs, level, wet)
    this.level = level
    return wet
  }

  /** Lowest point of the vessel as it hangs now. */
  lowest(): number { let low = Infinity; for (const z of this.zs) low = Math.min(low, z); return low }

  /** Head of the water over a lip (0 the first, 1 the last). */
  head(side: number): number { return this.volume > 0 ? Math.max(0, this.level - this.lips[side * 2 + 1]) : 0 }

  /** Where the surface meets the vessel's walls, or the line across its mouth: least and greatest x. */
  span(): [number, number] {
    const { xs, zs, level } = this
    let from = Infinity, to = -Infinity
    for (let i = 0; i < xs.length; i++) {
      const j = i + 1 < xs.length ? i + 1 : 0
      if ((zs[i] <= level) === (zs[j] <= level)) continue
      const x = xs[i] + (xs[j] - xs[i]) * (level - zs[i]) / (zs[j] - zs[i])
      from = Math.min(from, x); to = Math.max(to, x)
    }
    return from <= to ? [from, to] : [0, 0]
  }

  /** What something dropping in at `x` meets: the water, or the vessel's floor (−Infinity past its lips). */
  top(x: number): number {
    const { xs, zs } = this
    let floor = Infinity
    for (let i = 1; i < xs.length; i++) {
      const from = xs[i - 1], to = xs[i]
      if ((x < from) === (x < to)) continue
      floor = Math.min(floor, zs[i - 1] + (zs[i] - zs[i - 1]) * (x - from) / (to - from))
    }
    return floor === Infinity ? -Infinity : this.volume > 0 ? Math.max(floor, this.level) : floor
  }

  /** How far along the way from (x0, z0) to (x1, z1) something first meets the vessel's wall or its water (0–1), or −1. */
  meets(x0: number, z0: number, x1: number, z1: number): number {
    const { xs, zs, level } = this, dx = x1 - x0, dz = z1 - z0
    let first = Infinity
    for (let i = 1; i < xs.length; i++) {
      const ax = xs[i - 1] - x0, az = zs[i - 1] - z0, bx = xs[i] - xs[i - 1], bz = zs[i] - zs[i - 1], turn = dx * bz - dz * bx
      if (Math.abs(turn) < 1e-12) continue
      const way = (ax * bz - az * bx) / turn, along = (ax * dz - az * dx) / turn
      if (way >= 0 && way <= 1 && along >= 0 && along <= 1) first = Math.min(first, way)
    }
    if (this.volume > 0 && dz < 0 && z0 >= level && z1 <= level) {
      const way = (level - z0) / dz, x = x0 + dx * way, [from, to] = this.span()
      if (x >= from && x <= to) first = Math.min(first, way)
    }
    return first === Infinity ? -1 : first
  }

  /** Volume held when the water stands at the lower lip, as the vessel hangs now. */
  brimful(): number {
    wetted(this.xs, this.zs, Math.min(this.lips[1], this.lips[3]), this.wet)
    return this.wet.area * this.width
  }

  /** Let what stands above a lip run over it for `h` seconds. */
  pour(h: number): void {
    for (let side = 0; side < 2; side++) {
      const head = this.level - this.lips[side * 2 + 1]
      if (head <= 0 || this.volume <= 0) continue
      const speed = OVERFALL * Math.sqrt(head), out = Math.min(this.volume, speed * head * this.width * h)
      this.volume -= out; this.poured[side] += out
      this.pourSpeed = Math.max(this.pourSpeed, Math.sqrt(G * head * 2 / 3))
    }
  }
}

// ---------------------------------------------------------------------------
// Scoops

export interface ScoopShape {
  /** Compartments, each a section in the plane of the swing: x forwards, z up, pivot at the origin. */
  trays: readonly (readonly Point[])[]
  /** Length of the vessel along its axle (m). */
  width: number
  /** Stops of the swing (rad); positive tips forwards (+x down). */
  back: number
  forth: number
  /** Dry mass (kg) and where it acts, relative to the pivot. */
  mass: number
  centre: Point
  /** Resistance of the axle and the air (N·m·s). */
  damping: number
}

export class ScoopBody {
  angle: number
  speed = 0
  readonly trays: Tray[]
  readonly inertia: number
  /** Speed at which it struck a stop in the last step (rad/s), signed with the stop. */
  knock = 0

  constructor(readonly shape: ScoopShape) {
    this.angle = shape.back
    this.trays = shape.trays.map(section => new Tray(section, shape.width))
    // A shell with its mass spread along the section's outline, about the pivot.
    let sum = 0, count = 0
    for (const section of shape.trays) for (const [x, z] of section) { sum += x * x + z * z; count++ }
    this.inertia = shape.mass * (sum / count * 0.7 + shape.centre[0] ** 2 + shape.centre[1] ** 2)
    for (const tray of this.trays) { tray.turn(this.angle); tray.settle() }
  }

  /** Torque of the vessel's own weight at an angle (N·m, + tips forwards). */
  dryTorque(angle: number): number {
    const { mass, centre: [x, z] } = this.shape
    return mass * G * (x * Math.cos(angle) + z * Math.sin(angle))
  }

  step(dt: number): void {
    const { shape, trays } = this
    this.knock = 0
    for (const tray of trays) { tray.poured.fill(0); tray.pourSpeed = 0 }
    const substeps = 4, h = dt / substeps
    for (let n = 0; n < substeps; n++) {
      let torque = this.dryTorque(this.angle), inertia = this.inertia
      for (const tray of trays) {
        if (tray.volume <= 0) continue
        tray.turn(this.angle)
        const { x, z, area } = tray.settle(), mass = RHO * tray.volume
        torque += mass * G * x
        inertia += mass * (x * x + z * z + area * 0.1)
        tray.pour(h)
      }
      // The axle's drag is implicit: it slows the swing, never turns it round.
      this.speed = (this.speed + torque / inertia * h) / (1 + shape.damping / inertia * h)
      this.angle += this.speed * h
      if (this.angle > shape.forth || this.angle < shape.back) {
        const stop = this.angle > shape.forth ? shape.forth : shape.back
        if (Math.abs(this.speed) > Math.abs(this.knock)) this.knock = this.speed
        this.angle = stop
        this.speed *= -0.18
        if (Math.abs(this.speed) < 0.08) this.speed = 0
      }
    }
    for (const tray of trays) tray.turn(this.angle)
  }

  held(): number {
    let sum = 0
    for (const tray of this.trays) sum += tray.volume
    return sum
  }

  reset(): void {
    this.angle = this.shape.back; this.speed = 0; this.knock = 0
    for (const tray of this.trays) { tray.volume = 0; tray.poured.fill(0); tray.turn(this.angle); tray.settle() }
  }
}

/** A pail's section at size 1, tail to spout; its pivot sits low, under the spout's foot. */
export const PAIL: readonly Point[] = [[-0.19, 0.25], [-0.17, -0.03], [-0.09, -0.09], [0.09, -0.09], [0.17, -0.03], [0.37, 0.21]]
/** Share of a brimful at which a pail tips. */
const PAIL_TIPS = 0.78
/** How far over it swings (rad). */
const PAIL_TIPPED = 1.1

export function pailShape(size: number, width: number): ScoopShape {
  const section = PAIL.map(([x, z]): Point => [x * size, z * size])
  const probe = new Tray(section, width)
  probe.turn(0)
  probe.volume = probe.brimful() * PAIL_TIPS
  // The tail is weighted to balance that much water, level on its stop.
  const load = RHO * probe.volume * probe.settle().x
  const mass = 7 + 22 * size * size * width
  return { trays: [section], width, back: 0, forth: PAIL_TIPPED, mass, centre: [-load / mass, -0.09 * size], damping: 3.2 * size * size * width }
}

/** A seesaw's right tray at size 1: divider, foot of the divider, end of the floor, raised lip. */
export const SEESAW_FOOT = 0.27
export const SEESAW: readonly Point[] = [[0.012, 0.36 + SEESAW_FOOT], [0.012, SEESAW_FOOT], [0.6, SEESAW_FOOT], [0.68, 0.05 + SEESAW_FOOT]]
const SEESAW_TILT = 0.34

export function seesawShape(size: number, width: number): ScoopShape {
  const right = SEESAW.map(([x, z]): Point => [x * size, z * size])
  const left = right.map(([x, z]): Point => [-x, z]).reverse()
  const mass = 9 + 26 * size * size * width
  return { trays: [left, right], width, back: -SEESAW_TILT, forth: SEESAW_TILT, mass, centre: [0, SEESAW_FOOT * size * 0.75], damping: 9 * size * size * width }
}

// ---------------------------------------------------------------------------
// The bucket-hauled sluice gate

export interface GateShape {
  width: number
  /** Height of the blade: water spills over it into the bucket. */
  blade: number
  /** How far it can rise. */
  travel: number
  bladeMass: number
  bucketMass: number
  /** Inside radius and height of the bucket. */
  radius: number
  depth: number
  /** Area of the leak in its floor (m²). */
  leak: number
}

/** Wet ceramic on wood, standing and sliding. */
const STICTION = 0.42, SLIDING = 0.2
const CONTRACTION = 0.61

export class GateBody {
  /** Opening under the blade (m), its speed, and the water in the bucket (m³). */
  lift = 0
  speed = 0
  volume = 0
  /** What left the bucket through its leak in the last step (m³). */
  leaked = 0
  /** Speed at which the blade struck its sill or its stop in the last step (m/s, signed). */
  knock = 0
  readonly capacity: number

  constructor(readonly shape: GateShape) {
    this.capacity = Math.PI * shape.radius ** 2 * shape.depth
  }

  /** Discharge under the blade per metre of width for a head of water behind it (m²/s). */
  under(head: number): number {
    if (head <= 0 || this.lift <= 0) return 0
    return Math.min(OVERFALL * head * Math.sqrt(head), CONTRACTION * this.lift * Math.sqrt(2 * G * head))
  }

  /** Discharge over the top of the blade per metre of width (m²/s). */
  over(head: number): number {
    const above = head - this.lift - this.shape.blade
    return above > 0 ? OVERFALL * above * Math.sqrt(above) : 0
  }

  /** Take in what fell into the bucket; returns what it had no room for. */
  fill(volume: number): number {
    const room = Math.max(0, Math.min(volume, this.capacity - this.volume))
    this.volume += room
    return volume - room
  }

  step(dt: number, head: number): void {
    const { shape } = this
    const level = this.volume / (Math.PI * shape.radius ** 2)
    this.leaked = Math.min(this.volume, CONTRACTION * shape.leak * Math.sqrt(2 * G * level) * dt)
    this.volume -= this.leaked
    this.knock = 0
    // Rope over a pulley: bucket down, blade up. The water presses the blade against its guides.
    const wet = Math.min(shape.blade, Math.max(0, head - this.lift)), press = 0.5 * RHO * G * shape.width * wet * (2 * Math.max(0, head - this.lift) - wet)
    const mass = shape.bladeMass + shape.bucketMass + RHO * this.volume
    const pull = (shape.bucketMass + RHO * this.volume - shape.bladeMass) * G
    if (Math.abs(this.speed) < 1e-3 && Math.abs(pull) <= STICTION * press) { this.speed = 0; return }
    const before = this.speed, direction = Math.abs(before) >= 1e-3 ? Math.sign(before) : Math.sign(pull)
    this.speed += (pull - direction * SLIDING * press - 26 * before) / mass * dt
    if (before * this.speed < 0) this.speed = 0
    this.lift += this.speed * dt
    if (this.lift >= shape.travel || this.lift <= 0) {
      const stop = this.lift >= shape.travel ? shape.travel : 0
      if ((stop > 0) === (this.speed > 0)) this.knock = this.speed
      this.lift = stop; this.speed = 0
    }
  }

  reset(): void { this.lift = 0; this.speed = 0; this.volume = 0; this.leaked = 0; this.knock = 0 }
}

// ---------------------------------------------------------------------------
// Dominoes in the current

export interface TileShape {
  height: number
  width: number
  mass: number
  /** Righting moment of the counterweight under its hinge, per sin of the lean (N·m). */
  righting: number
  /** Furthest lean downstream (rad). */
  flat: number
}

const TILE_DRAG = 1.7
/** Points along a tile where the push of the water is summed. */
const SAMPLES = 4

export class TileRow {
  readonly angles: Float64Array
  readonly speeds: Float64Array
  /** Arc length of each hinge along the channel. */
  readonly at: Float64Array
  /** Speed at which each tile struck its neighbour or the bed in the last step (rad/s). */
  readonly clacks: Float64Array
  private readonly inertia: number

  constructor(readonly shape: TileShape, readonly channel: OpenChannel, positions: readonly number[]) {
    this.at = Float64Array.from(positions)
    this.angles = new Float64Array(positions.length)
    this.speeds = new Float64Array(positions.length)
    this.clacks = new Float64Array(positions.length)
    this.inertia = shape.mass * shape.height ** 2 / 3 * 1.25
  }

  step(dt: number): void {
    const { shape, channel, angles, speeds, at, clacks, inertia } = this
    const { h, u, ds, width } = channel, push = 0.5 * RHO * TILE_DRAG * shape.width
    clacks.fill(0)
    for (let i = 0; i < angles.length; i++) {
      const cell = Math.min(channel.n - 1, Math.floor(at[i] / ds)), depth = h[cell]
      const cos = Math.cos(angles[i]), sin = Math.sin(angles[i])
      let torque = -shape.righting * sin, drag = 0, force = 0
      if (depth > 1e-4) {
        // The water runs up a tile that stands against it.
        const flow = (u[cell] + u[cell + 1]) / 2
        const reach = Math.min(shape.height, (depth + 0.25 * flow * flow / G * cos) / Math.max(0.2, cos)), part = reach / SAMPLES
        for (let k = 0; k < SAMPLES; k++) {
          const s = (k + 0.5) * part, slip = flow * cos - speeds[i] * s, load = push * Math.abs(slip) * part
          torque += load * flow * cos * s; drag += load * s * s
          force += load * slip * cos
        }
        // What pushes the tile holds the water back; it never turns it round.
        const held = h[cell] * ds * width * RHO
        const slow = Math.min(0.5, Math.abs(force) * dt / Math.max(1e-6, held * Math.max(0.05, Math.abs(flow)))) * Math.sign(force * flow || 1)
        u[cell] -= u[cell] * slow * 0.5
        if (cell + 1 < channel.n) u[cell + 1] -= u[cell + 1] * slow * 0.5
      }
      speeds[i] = (speeds[i] + torque / inertia * dt) / (1 + (drag + 0.05) / inertia * dt)
      angles[i] += speeds[i] * dt
      if (angles[i] > shape.flat) { clacks[i] = Math.max(clacks[i], speeds[i]); angles[i] = shape.flat; speeds[i] *= -0.1 }
      else if (angles[i] < 0) { angles[i] = 0; speeds[i] *= -0.25; if (Math.abs(speeds[i]) < 0.1) speeds[i] = 0 }
    }
    for (let i = 0; i + 1 < angles.length; i++) this.lean(i, i + 1)
    for (let i = angles.length - 2; i >= 0; i--) this.lean(i, i + 1)
  }

  /** Tile `i`, leaning over, rests its top edge against the back of tile `j`. */
  private lean(i: number, j: number): void {
    const { shape, angles, speeds, at, clacks } = this, H = shape.height, gap = at[j] - at[i]
    const beyond = H * Math.sin(angles[i]) - gap, up = H * Math.cos(angles[i])
    if (beyond <= 0) return
    const least = Math.atan2(beyond, up)
    if (angles[j] >= least) return
    // How fast tile j has to turn to keep ahead of tile i's edge.
    const r2 = beyond * beyond + up * up, ratio = (H * Math.cos(angles[i]) * up + H * Math.sin(angles[i]) * beyond) / r2
    const closing = ratio * speeds[i] - speeds[j]
    if (closing > 0) {
      const impulse = closing / (1 + ratio * ratio)
      speeds[i] -= ratio * impulse; speeds[j] += impulse
      clacks[j] = Math.max(clacks[j], closing)
    }
    angles[j] = Math.min(shape.flat, least)
  }

  reset(): void { this.angles.fill(0); this.speeds.fill(0); this.clacks.fill(0) }
}
