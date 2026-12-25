import type { Vec2 } from './polygon'

/**
 * Water-driven machinery. A tipper (shishi-odoshi) is a pivoted tube under a
 * spout: its open mouth rests high, fills, and once heavy enough swings down,
 * pours its load in one surge and swings back. Paddle wheels turn in the
 * falls and over the terrace steps at a speed set by the discharge.
 */

/** Mouth-side arm of the tipper tube, pivot to mouth (m). */
export const TIPPER_ARM = 0.55
/** Counterweight arm, pivot to the closed end (m). */
export const TIPPER_TAIL = 0.32
export const TIPPER_RADIUS = 0.15
/** Resting tilt (mouth up) and full tip (mouth down), radians. */
export const TIPPER_REST = 0.35
export const TIPPER_TIPPED = -0.5
/** Bamboo node closing the water chamber, just on the mouth side of the pivot. */
export const TIPPER_NODE = -0.04
/**
 * The raised mouth's centre sits this far beyond the spout lip. The slowest
 * jet, about 0.36 m/s, travels some 7 cm on its way down to the mouth and a
 * full one 20 cm: both pass between its rims.
 */
export const TIPPER_MOUTH_REACH = 0.1
/** Mouth rim below the spout crest at rest. */
export const TIPPER_MOUTH_DROP = 0.12
/** Swing down, pour and swing back (s). */
export const TIPPER_TIP_TIME = 0.38
export const TIPPER_POUR_TIME = 0.55
export const TIPPER_RETURN_TIME = 0.75

export interface TipperFrame {
  pivot: Vec2
  pivotZ: number
  /** Unit direction from the mouth towards the pivot (the spout's direction). */
  direction: Vec2
}

/** Pivot of a tipper hung under a spout whose lip ends at `lipEnd`. */
export function tipperFrame(lipEnd: Vec2, direction: Vec2, crest: number): TipperFrame {
  const mouthX = TIPPER_MOUTH_REACH, mouthZ = crest - TIPPER_MOUTH_DROP
  const along = mouthX + TIPPER_ARM * Math.cos(TIPPER_REST)
  return {
    pivot: [lipEnd[0] + direction[0] * along, lipEnd[1] + direction[1] * along],
    pivotZ: mouthZ - TIPPER_ARM * Math.sin(TIPPER_REST),
    direction,
  }
}

/**
 * A point on the tube at signed distance `s` from the pivot (negative towards
 * the mouth) for a tilt `angle` (positive lifts the mouth), `lift` off its
 * axis: square to it, so upwards and, with the mouth raised, towards the tail.
 */
export function tipperPoint(frame: TipperFrame, s: number, angle: number, lift = 0): [number, number, number] {
  const along = s * Math.cos(angle) + lift * Math.sin(angle)
  const up = -s * Math.sin(angle) + lift * Math.cos(angle)
  return [frame.pivot[0] + frame.direction[0] * along, frame.pivot[1] + frame.direction[1] * along, frame.pivotZ + up]
}

/**
 * Share of the water off a spout that shoots into a tube's open mouth. The
 * sheet leaves (x, y) level at `speed` along the tube, its surface at `z` and
 * `depth` thick. Every layer of it falls on the same parabola, each from its
 * own height: in go those that pass under the mouth's upper rim and over its
 * lower one.
 */
export function mouthShare(frame: TipperFrame, angle: number, [x, y]: Vec2, z: number, depth: number, speed: number): number {
  const [dx, dy] = frame.direction
  // How far below the surface the layer lies that just touches a rim.
  const layer = (rim: number) => {
    const [px, py, pz] = tipperPoint(frame, -TIPPER_ARM, angle, rim), seconds = Math.max(0, (px - x) * dx + (py - y) * dy) / Math.max(0.05, speed)
    return z - 9.81 / 2 * seconds * seconds - pz
  }
  const share = (Math.min(depth, layer(-TIPPER_RADIUS)) - Math.max(0, layer(TIPPER_RADIUS))) / Math.max(1e-4, depth)
  return Math.min(1, Math.max(0, share))
}

/** Where the surge from a fully tipped tube comes down. */
export function tipperLanding(frame: TipperFrame): Vec2 {
  const [x, y] = tipperPoint(frame, -TIPPER_ARM - 0.06, TIPPER_TIPPED)
  return [x, y]
}

/** The upright circle a noria's floats sweep: its axle, radius, width and the way the water runs beneath it. */
export interface WheelSweep { center: Vec2; direction: Vec2; radius: number; hub: number; width: number; kind?: string }

/**
 * Seconds until water falling from (x, y, z) strikes a noria's floats on the
 * side the water comes from, or -1 when it falls clear of the wheel.
 */
export function strikesNoria(wheel: WheelSweep, x: number, y: number, z: number, vx: number, vy: number, down = 0): number {
  if (wheel.kind === 'screw') return -1
  const [dx, dy] = wheel.direction, px = x - wheel.center[0], py = y - wheel.center[1]
  const along = px * dx + py * dy, speed = vx * dx + vy * dy
  if (Math.abs(along) > wheel.radius * 2.2) return -1
  for (let t = 0; ; t += 0.015) {
    const a = along + speed * t, up = z - down * t - 9.81 / 2 * t * t - wheel.hub
    if (up < -wheel.radius || a > 0) return -1
    if (a * a + up * up > wheel.radius * wheel.radius) continue
    return Math.abs((py + vy * t) * dx - (px + vx * t) * dy) < wheel.width / 2 + 0.05 ? t : -1
  }
}

/** Lowest point the tube reaches while tipped. */
export function tipperLowest(frame: TipperFrame): number {
  return tipperPoint(frame, -TIPPER_ARM, TIPPER_TIPPED)[2] - TIPPER_RADIUS
}

/** Spout wheels hang this far below the crest, clear of the channel slab. */
export const SPOUT_WHEEL_DROP = 0.18

/** Spout paddle wheel radius for a fall from `crest` onto a bed at `floor`. */
export function spoutWheelRadius(crest: number, floor: number): number {
  return Math.max(0.14, Math.min(0.3, (crest - SPOUT_WHEEL_DROP - floor - 0.08) / 2))
}

/**
 * A sill wheel's axle rests on the walls beside the gate, high enough for a
 * duck to ride through between two paddles; the tips just clear the crest and
 * dip into the sheet running over it.
 */
export const SILL_WHEEL_RADIUS = 0.45
export const SILL_WHEEL_LIFT = SILL_WHEEL_RADIUS + 0.01
/** The wheel stands over the gate, a little way down the fall. */
export const SILL_WHEEL_REACH = 0.06
const SPOUT_WHEEL_BUCKETS = 12
const SILL_WHEEL_PADDLES = 7

export function paddleCount(wheel: { overshot: boolean }): number {
  return wheel.overshot ? SPOUT_WHEEL_BUCKETS : SILL_WHEEL_PADDLES
}

/** The gate's bucket hangs this far in front of the blade, under the end of its tongue. */
export const GATE_BUCKET_REACH = 0.44
/** How far the bucket's rim hangs under the top of the shut blade. */
export const GATE_BUCKET_DROP = 0.09
export const GATE_BUCKET_RADIUS = 0.17
export const GATE_BUCKET_DEPTH = 0.27
/** A domino: height, thickness, and its width as a share of the channel's. */
export const TILE_HEIGHT = 0.34
export const TILE_THICKNESS = 0.045
export const TILE_SHARE = 0.68

const smooth = (t: number) => { const x = Math.min(1, Math.max(0, t)); return x * x * (3 - 2 * x) }

export type TipperPhase = 0 | 1 | 2 | 3
export const FILLING: TipperPhase = 0
export const TIPPING: TipperPhase = 1
export const POURING: TipperPhase = 2
export const RETURNING: TipperPhase = 3

/** Tilt of a tipper for its phase, time in phase and fill fraction. */
export function tipperAngle(phase: TipperPhase, t: number, fill: number): number {
  switch (phase) {
    case FILLING: return TIPPER_REST - 0.12 * smooth(fill)
    case TIPPING: {
      // Accelerates as the load moves past the pivot.
      const x = Math.min(1, t / TIPPER_TIP_TIME)
      return TIPPER_REST - 0.12 + (TIPPER_TIPPED - TIPPER_REST + 0.12) * x * x
    }
    case POURING: return TIPPER_TIPPED
    default: {
      // Swings back and knocks against its rest stone with a small rebound.
      const x = Math.min(1, t / TIPPER_RETURN_TIME)
      const knock = x > 0.72 ? Math.sin((x - 0.72) / 0.28 * Math.PI) * 0.05 * (1 - x) * 4 : 0
      return TIPPER_TIPPED + (TIPPER_REST - TIPPER_TIPPED) * smooth(x / 0.72) - knock
    }
  }
}

/** The point at arc length `s` along a path, and the way the path runs there (plan angle). */
export function pointAlong(path: readonly (readonly [number, number, number])[], s: number): { x: number; y: number; z: number; heading: number } {
  let from = 0
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    if (from + length >= s || i === path.length - 1) {
      const t = Math.min(1, Math.max(0, (s - from) / Math.max(1e-6, length)))
      return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, z: a[2] + (b[2] - a[2]) * t, heading: Math.atan2(b[1] - a[1], b[0] - a[0]) }
    }
    from += length
  }
  const [x, y, z] = path[0]
  return { x, y, z, heading: 0 }
}
