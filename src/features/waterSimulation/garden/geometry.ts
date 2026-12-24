import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { Edge, GardenLayout } from './layout'
import { difference, intersection, offset, polygon, regionContains, regions, shapeOf, type Region, type Ring, type Vec2 } from './polygon'
import type { Vec3 } from './designs'

/** No wall-height scaling for solids tagged with this floor. */
const UNSCALED = 99
/** Ceramic reaches this far under the lawn, so no foot ever shows a gap. */
const FOOTING = -0.12

function toShape(region: Region): THREE.Shape {
  const shape = new THREE.Shape(region.outer.map(([x, y]) => new THREE.Vector2(x, y)))
  shape.holes = region.holes.map(hole => new THREE.Path(hole.map(([x, y]) => new THREE.Vector2(x, y))))
  return shape
}

/** Rows of a wall's section: offset outwards from the compiled face, height. */
type WallProfile = readonly (readonly [number, number])[]

/**
 * A basin wall: its faces stand exactly on the compiled outline, where the
 * water meets them, and it is finished by a slim coping — a bead that
 * overhangs both faces by a couple of centimetres above a shadow line.
 */
const wallProfile = (bottom: number, top: number): WallProfile => [
  [0, bottom], [0, top - 0.122], [0.006, top - 0.112], [0.019, top - 0.104], [0.027, top - 0.088], [0.029, top - 0.064],
  [0.025, top - 0.04], [0.013, top - 0.02], [-0.006, top - 0.007], [-0.03, top - 0.001], [-0.055, top],
]
/** A plain panel with a slightly eased top edge. */
const panelProfile = (bottom: number, top: number): WallProfile => [[0, bottom], [0, top - 0.02], [-0.006, top - 0.006], [-0.02, top]]

/** Outward mitre at each point of a ring (outer rings counter-clockwise, holes clockwise). */
function mitres(ring: Ring): Vec2[] {
  const n = ring.length
  const normals = ring.map((p, i) => {
    const q = ring[(i + 1) % n], dx = q[0] - p[0], dy = q[1] - p[1], l = Math.hypot(dx, dy) || 1
    return [dy / l, -dx / l] as Vec2
  })
  return ring.map((_, i) => {
    const a = normals[(i + n - 1) % n], b = normals[i], k = Math.max(0.5, 1 + a[0] * b[0] + a[1] * b[1])
    return [(a[0] + b[0]) / k, (a[1] + b[1]) / k] as Vec2
  })
}

/** Raise a region to a solid whose section follows `profile`, closed on top; `foot` may end it higher at some points. */
function castSolid(region: Region, profile: WallProfile, floor = UNSCALED, foot?: (at: Vec2) => number): THREE.BufferGeometry {
  const positions: number[] = [], index: number[] = []
  const crowns: THREE.Vector2[][] = [], crownIds: number[] = []
  for (const ring of [region.outer, ...region.holes]) {
    const n = ring.length, m = mitres(ring), base = positions.length / 3
    profile.forEach(([out, z], row) => ring.forEach(([x, y], i) => positions.push(x + m[i][0] * out, y + m[i][1] * out, row || !foot ? z : foot([x, y]))))
    for (let row = 0; row + 1 < profile.length; row++) for (let i = 0; i < n; i++) {
      const a = base + row * n + i, b = base + row * n + (i + 1) % n
      index.push(a, b, a + n, b, b + n, a + n)
    }
    const [inset] = profile[profile.length - 1], top = base + (profile.length - 1) * n
    crowns.push(ring.map(([x, y], i) => new THREE.Vector2(x + m[i][0] * inset, y + m[i][1] * inset)))
    for (let i = 0; i < n; i++) crownIds.push(top + i)
  }
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(crowns[0], crowns.slice(1))) {
    const [p, q, r] = [a, b, c].map(v => crownIds[v])
    const area = (positions[q * 3] - positions[p * 3]) * (positions[r * 3 + 1] - positions[p * 3 + 1]) - (positions[r * 3] - positions[p * 3]) * (positions[q * 3 + 1] - positions[p * 3 + 1])
    if (area >= 0) index.push(p, q, r); else index.push(p, r, q)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  geometry.setAttribute('aFloor', new THREE.Float32BufferAttribute(new Float32Array(positions.length / 3).fill(floor), 1))
  return geometry
}

function flat(region: Region, z: number): THREE.BufferGeometry {
  const indexed = new THREE.ShapeGeometry(toShape(region), 4)
  indexed.translate(0, 0, z)
  indexed.deleteAttribute('uv')
  // Beds merge with the (non-indexed) extruded pool slabs.
  const geometry = indexed.toNonIndexed()
  indexed.dispose()
  return geometry
}

function slab(region: Region, bottom: number, top: number): THREE.BufferGeometry {
  const geometry = new THREE.ExtrudeGeometry(toShape(region), { depth: top - bottom, bevelEnabled: false, curveSegments: 4 })
  geometry.translate(0, 0, bottom)
  geometry.deleteAttribute('uv')
  return geometry
}

/** Channel cross-section above and below its bed; the inner half-width is added at build time. */
export const CHANNEL_WALL = 0.14
export const CHANNEL_SIDE = 0.05
export const CHANNEL_BOTTOM = 0.07

const between = (a: Vec3, b: Vec3, t: number): Vec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]

/** Turns sharper than this (rad) at one point are rounded off. */
const SHARP_TURN = 0.45
/** Least bend radius of a channel's centreline: its inner cheek still turns a corner. */
const BEND_RADIUS = 0.42

/** Replace each sharp corner of a channel's plan with a smooth bend. */
function eased(path: readonly Vec3[]): Vec3[] {
  let points = path.slice()
  for (let i = 1; i + 1 < points.length; i++) {
    const p = points[i], a = points[i - 1], b = points[i + 1]
    const u = Math.atan2(p[1] - a[1], p[0] - a[0]), v = Math.atan2(b[1] - p[1], b[0] - p[0])
    const turn = Math.abs(Math.atan2(Math.sin(v - u), Math.cos(v - u)))
    if (turn < SHARP_TURN || Math.hypot(p[0] - a[0], p[1] - a[1]) < 1e-3 || Math.hypot(b[0] - p[0], b[1] - p[1]) < 1e-3) continue
    // Walk the same way back and forth along the path, over as many short
    // segments as it takes, and join the two points with a cubic.
    const want = BEND_RADIUS * Math.tan(Math.min(turn, 2.2) / 2)
    const walk = (dir: 1 | -1) => {
      let left = want, k = i
      for (;;) {
        const next = k + dir
        if (next < 0 || next >= points.length) return { at: points[k], index: k, from: points[k - dir], short: left }
        const length = Math.hypot(points[next][0] - points[k][0], points[next][1] - points[k][1])
        if (length >= left) return { at: between(points[k], points[next], left / length), index: dir > 0 ? k + 1 : k - 1, from: points[k], short: 0 }
        left -= length; k = next
      }
    }
    const before = walk(-1), after = walk(1)
    const heading = (from: Vec3, to: Vec3): Vec2 => { const dx = to[0] - from[0], dy = to[1] - from[1], l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l] }
    const ta = heading(before.at, before.from), tb = heading(after.from, after.at)
    const chord = Math.hypot(after.at[0] - before.at[0], after.at[1] - before.at[1]), handle = chord * 0.39
    const bend: Vec3[] = []
    for (let k = 0; k <= 14; k++) {
      const t = k / 14, w = 1 - t, c0 = w * w * w, c1 = 3 * w * w * t, c2 = 3 * w * t * t, c3 = t * t * t
      bend.push([0, 1].map(d => before.at[d] * (c0 + c1) + after.at[d] * (c2 + c3) + ta[d] * handle * c1 - tb[d] * handle * c2).concat(before.at[2] + (after.at[2] - before.at[2]) * t) as unknown as Vec3)
    }
    const head = points.slice(0, before.short ? before.index : before.index + 1), tail = points.slice(after.short ? after.index + 1 : after.index)
    points = [...head, ...bend, ...tail]
    i = head.length + bend.length - 1
  }
  return points
}

/**
 * The course a channel is built along: samples at about `step` spacing, with
 * sharp corners rounded so that water and ceramic turn together.
 */
export function resample(course: readonly Vec3[], step: number): Vec3[] {
  const path = eased(course)
  const result: Vec3[] = [path[0]]
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / step))
    for (let k = 1; k <= n; k++) result.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n, a[2] + (b[2] - a[2]) * k / n])
  }
  return result
}

/** Horizontal unit tangent at each sample (averaged at corners). */
export function tangents(points: readonly Vec3[]): Vec2[] {
  return points.map((_, i) => {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)]
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1
    return [dx / l, dy / l] as Vec2
  })
}

/** Points on an arc, both ends included. */
function arcPoints(cx: number, cy: number, r: number, from: number, to: number, count: number): [number, number][] {
  return Array.from({ length: count + 1 }, (_, i) => {
    const a = from + (to - from) * i / count
    return [cx + Math.cos(a) * r, cy + Math.sin(a) * r]
  })
}

interface ChannelSection { half: number; wall?: number; side?: number; bed?: number; inset?: number }

/**
 * Section of an open channel as (side, up) about its bed, counter-clockwise:
 * round-topped cheeks, `side` thick, softly rounded inside and out. `inset`
 * shrinks the ceramic towards its own middle, to round off an end.
 */
function channelSection({ half, wall = CHANNEL_WALL, side = CHANNEL_SIDE, bed = 0, inset = 0 }: ChannelSection): [number, number][] {
  const inner = half + inset, outer = half + side - inset, low = -CHANNEL_BOTTOM + inset, floor = bed - inset
  const cheek = (outer - inner) / 2, top = wall - inset, foot = Math.min(0.075, (top - low) * 0.45), fillet = Math.min(0.035, Math.max(0.002, (top - floor) * 0.4))
  return [
    ...arcPoints(-inner - cheek, top - cheek, cheek, 0, Math.PI, 5),
    ...arcPoints(-outer + foot, low + foot, foot, Math.PI, Math.PI * 1.5, 4),
    ...arcPoints(outer - foot, low + foot, foot, Math.PI * 1.5, Math.PI * 2, 4),
    ...arcPoints(inner + cheek, top - cheek, cheek, 0, Math.PI, 5),
    ...arcPoints(inner - fillet, floor + fillet, fillet, 0, -Math.PI / 2, 3),
    ...arcPoints(-inner + fillet, floor + fillet, fillet, -Math.PI / 2, -Math.PI, 3),
  ]
}

interface Station { at: Vec3; tangent: Vec2; section: [number, number][] }

/**
 * Skin over a row of rings, `n` points each, counter-clockwise when seen from
 * behind; its ends stay open. `split` leaves out the face from the last point
 * of a ring to its first: one that is buried, and would only darken the edges.
 */
function tube(positions: number[], n: number, split = false): THREE.BufferGeometry {
  const index: number[] = []
  for (let k = 0; (k + 2) * n * 3 <= positions.length; k++) for (let i = 0; i < (split ? n - 1 : n); i++) {
    const a = k * n + i, b = k * n + (i + 1) % n
    index.push(a, b, a + n, b, b + n, a + n)
  }
  const skin = new THREE.BufferGeometry()
  skin.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  skin.setIndex(index)
  skin.computeVertexNormals()
  return clean(skin)
}

/** The points of a section where it stands. */
const standing = ({ at, tangent, section }: Station): Vec3[] => section.map(([side, up]) => [at[0] - tangent[1] * side, at[1] + tangent[0] * side, at[2] + up])

/** A flat lid over a section, facing the way it is walked or back. */
function lid(station: Station, forward: boolean): THREE.BufferGeometry {
  const points = standing(station), geometry = new THREE.BufferGeometry()
  const faces = THREE.ShapeUtils.triangulateShape(station.section.map(([x, y]) => new THREE.Vector2(x, y)), []).flatMap(([a, b, c]) => forward ? [a, b, c] : [a, c, b])
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(faces.flatMap(v => points[v]), 3))
  geometry.computeVertexNormals()
  return geometry
}

function joined(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts, false)!
  parts.forEach(part => part.dispose())
  return merged
}

/** Skin a row of like sections; both ends are closed flat. */
function loft(stations: readonly Station[], split = false): THREE.BufferGeometry {
  return joined([tube(stations.flatMap(standing).flat(), stations[0].section.length, split), lid(stations[0], false), lid(stations[stations.length - 1], true)])
}

/** Length over which an open end takes its shape, and how far its nose curls beyond the lip. */
const FLARE = 0.42
const NOSE = 0.045
const NOSE_ROWS = [0.4, 0.72, 0.92, 1]
/** Length over which a channel's bed eases up from its pool's floor (m): an upright edge would draw a dark line through the water. */
const SILL_ROUND = 0.09

/** A quarter of an ellipse: from 1 at 0, where it stands upright, down to 0 at 1, where it lies level. */
const rounding = (t: number) => 1 - Math.sqrt(Math.max(0, 1 - (1 - Math.min(1, t)) ** 2))

/**
 * The shape of an open end `past` its lip (m; negative before it). The cheeks
 * hold the water up to the lip and draw in to just the width that falls from
 * it, growing a little stouter on the outside; beyond it all curls over.
 */
function endShape(past: number, flare: number): { pinch: number; wall: number; side: number; inset: number; drop: number } {
  const c = Math.min(1, Math.max(0, 1 + past / flare)), f = c * c * (3 - 2 * c), curl = past > 0 ? rounding(1 - past / NOSE) : 0
  return { pinch: 0.01 * f, wall: CHANNEL_WALL + 0.01 - 0.013 * f - 0.05 * curl, side: CHANNEL_SIDE + 0.014 * f * f, inset: 0.021 * curl, drop: 0.62 * NOSE * curl }
}

/**
 * An open channel along `points`, whose bed ends in a rounded nose the water
 * leaves cleanly. A closed start gets a back wall; at an open one the bed
 * eases up by `sill` from the pool's floor.
 */
function channel(points: readonly Vec3[], half: number, options: { closed?: boolean; embedded?: number; sill?: number } = {}): THREE.BufferGeometry {
  const t = tangents(points), stations: Station[] = []
  const walked = [0]
  for (let i = 1; i < points.length; i++) walked.push(walked[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]))
  const total = walked[walked.length - 1], flare = Math.min(FLARE, total * 0.6)
  const ahead = (p: Vec3, d: Vec2, s: number, drop = 0): Vec3 => [p[0] + d[0] * s, p[1] + d[1] * s, p[2] - drop]
  if (options.closed) for (const [s, bed, inset] of [[0, CHANNEL_WALL - 0.012, 0.018], [0.012, CHANNEL_WALL - 0.002, 0.004], [0.045, CHANNEL_WALL - 0.002, 0.002], [0.062, CHANNEL_WALL - 0.03, 0]] as const) {
    stations.push({ at: ahead(points[0], t[0], s), tangent: t[0], section: channelSection({ half, bed, inset }) })
  }
  const add = (at: Vec3, tangent: Vec2, past: number, bed = 0, tuck = 0) => {
    const { pinch, wall, side, inset, drop } = endShape(past, flare)
    stations.push({ at: ahead(at, tangent, Math.max(0, past), drop), tangent, section: channelSection({ half: (half - tuck) * (1 - pinch), wall, side, bed, inset }) })
  }
  // Inside a rim the cheeks stand a hair proud of the opening's sides.
  const tuck = (s: number) => options.embedded && s < options.embedded ? 0.006 : 0
  if (options.sill) for (const s of [0, 0.12, 0.25, 0.4, 0.55, 0.7, 0.85]) add(ahead(points[0], t[0], SILL_ROUND * s), t[0], -total, -options.sill * (1 - s) ** 2, tuck(0))
  points.forEach((p, i) => {
    if (options.closed && walked[i] < 0.075) { if (i === 0) stations.push({ at: ahead(p, t[0], 0.074), tangent: t[0], section: channelSection({ half }) }); return }
    if (!options.sill || walked[i] >= SILL_ROUND) add(p, t[i], walked[i] - total, 0, tuck(walked[i]))
  })
  for (const s of NOSE_ROWS) add(points[points.length - 1], t[t.length - 1], NOSE * s)
  return loft(stations)
}

/** A turned solid: (radius, height) rows from the bottom up, z upwards. */
function turned(profile: readonly (readonly [number, number])[], x: number, y: number, segments = 40, from = 0, sweep = Math.PI * 2): THREE.BufferGeometry {
  const geometry = new THREE.LatheGeometry(profile.map(([r, z]) => new THREE.Vector2(Math.max(r, 1e-4), z)), segments, from, sweep)
  geometry.rotateX(Math.PI / 2)
  geometry.translate(x, y, 0)
  return clean(geometry)
}

/** Catmull–Rom through profile points, for smooth turned shapes. */
function smoothProfile(points: readonly (readonly [number, number])[], count: number): [number, number][] {
  const curve = new THREE.SplineCurve(points.map(([r, z]) => new THREE.Vector2(r, z)))
  return curve.getPoints(count).map(p => [p.x, p.y] as [number, number])
}

/** A slim round column with a small base and a flaring capital. */
function column(x: number, y: number, bottom: number, top: number): THREE.BufferGeometry {
  const h = top - bottom, r = 0.05 + Math.min(0.022, h * 0.009), k = Math.min(1, h / 0.5)
  return turned([
    [r * 1.9, bottom - 0.12], [r * 1.9, bottom + 0.03 * k], [r * 1.78, bottom + 0.045 * k], [r * 1.35, bottom + 0.055 * k], [r * 1.12, bottom + 0.085 * k],
    [r * 1.05, bottom + h * 0.3], [r * 0.9, top - 0.17 * k], [r * 0.95, top - 0.13 * k], [r * 1.2, top - 0.085 * k], [r * 1.75, top - 0.045 * k], [r * 2.15, top - 0.026 * k], [r * 2.2, top + 0.012],
  ], x, y, 24)
}

/** A thin upright web: an outline in (along, z) extruded to `thickness` across `direction`. */
function web(origin: Vec2, direction: Vec2, outline: readonly (readonly [number, number])[], thickness: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(outline.map(([a, z]) => new THREE.Vector2(a, z)))
  const bevel = 0.012
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: thickness - 2 * bevel, bevelEnabled: true, bevelSize: bevel, bevelOffset: -bevel, bevelThickness: bevel, bevelSegments: 2, curveSegments: 4 })
  // Local x along the direction, local y up, extruded sideways about the middle.
  const [dx, dy] = direction
  geometry.translate(0, 0, -thickness / 2 + bevel)
  geometry.applyMatrix4(new THREE.Matrix4().set(dx, 0, dy, origin[0], dy, 0, -dx, origin[1], 0, 1, 0, 0, 0, 0, 0, 1))
  return clean(geometry)
}

/** Round every bend of a pipe run; the ends stay where they are. */
function bent(path: readonly Vec3[], radius: number): THREE.Vector3[] {
  const points = path.map(p => new THREE.Vector3(...p)), result = [points[0]]
  for (let i = 1; i + 1 < points.length; i++) {
    const back = points[i - 1].clone().sub(points[i]), on = points[i + 1].clone().sub(points[i])
    const cut = Math.min(radius, back.length() * 0.48, on.length() * 0.48)
    const a = points[i].clone().addScaledVector(back.normalize(), cut), b = points[i].clone().addScaledVector(on.normalize(), cut)
    for (let k = 0; k <= 10; k++) {
      // A quadratic through the corner is close to a circular elbow.
      const t = k / 10, u = 1 - t, w = 1.15, d = u * u + 2 * u * t * w + t * t
      result.push(new THREE.Vector3().addScaledVector(a, u * u / d).addScaledVector(points[i], 2 * u * t * w / d).addScaledVector(b, t * t / d))
    }
  }
  result.push(points[points.length - 1])
  return result
}

/** A round pipe along a polyline, carried without twist. */
function pipe(points: readonly THREE.Vector3[], radii: (index: number) => number, segments = 24): THREE.BufferGeometry {
  const positions: number[] = [], index: number[] = []
  let across = new THREE.Vector3(1, 0, 0)
  points.forEach((p, i) => {
    const t = points[Math.min(points.length - 1, i + 1)].clone().sub(points[Math.max(0, i - 1)]).normalize()
    if (i === 0) across = Math.abs(t.x) > 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    across.addScaledVector(t, -across.dot(t)).normalize()
    const up = t.clone().cross(across), r = radii(i)
    for (let k = 0; k < segments; k++) {
      const a = k / segments * Math.PI * 2, c = Math.cos(a) * r, s = Math.sin(a) * r
      positions.push(p.x + across.x * c + up.x * s, p.y + across.y * c + up.y * s, p.z + across.z * c + up.z * s)
    }
  })
  for (let i = 0; i + 1 < points.length; i++) for (let k = 0; k < segments; k++) {
    const a = i * segments + k, b = i * segments + (k + 1) % segments
    index.push(a, b, a + segments, b, b + segments, a + segments)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  return clean(geometry)
}

export interface GardenSolids {
  walls: THREE.BufferGeometry
  /** Floors as stepped slabs: what floating bodies come to rest on. */
  beds: THREE.BufferGeometry
  trim: THREE.BufferGeometry
  planterSoil: THREE.BufferGeometry | null
  /** Brass fittings: the siphon pipe and drain rings. */
  brass: THREE.BufferGeometry
  /** Dark openings: the pipe bore and drain holes. */
  openings: THREE.BufferGeometry
  /** Water standing in the source bowl. */
  bowl: THREE.BufferGeometry
}

/** Radius of the source bowl where water stands in it, and of the middle of its rim. */
export const BOWL_RADIUS = 0.362
const RIM_RADIUS = 0.396
/** Radius of the bends in which the rim swings out into the gutter's cheeks. */
const RIM_BEND = 0.11
/** The bowl's own dish ends here, and the gutter's floor rises out of it. */
const SILL_RADIUS = 0.35
const SILL_DEPTH = 0.05
/** The pier's plinth covers the hole the lawn leaves for it (see landscape.ts). */
export const PLINTH_RADIUS = 0.352
/** Length over which the gutter takes the shape of its lip. */
const SOURCE_FLARE = 0.12

/**
 * The source bowl and its gutter in plan, as (along, side) about the tower's
 * axis: like the lip of a jug, one coping runs up a cheek of the gutter,
 * round the bowl and down the other cheek.
 */
export interface SourcePlan {
  /** The middle of that coping, from the gutter's lip and back to it. */
  coping: Vec2[]
  /** Half the width it leaves the water at a distance along the gutter. */
  half: (along: number) => number
}

export function sourcePlan({ width, tower, lip }: GardenLayout['source']): SourcePlan {
  const reach = Math.hypot(lip[0] - tower[0], lip[1] - tower[1])
  // Each bend is an arc about a point outside, touching the rim's circle and the cheek's line.
  const cheek = width / 2 + CHANNEL_SIDE / 2, aside = cheek + RIM_BEND, bend = Math.sqrt((RIM_RADIUS + RIM_BEND) ** 2 - aside ** 2), turn = Math.atan2(aside, bend)
  const n = Math.ceil((reach - bend) / 0.05), left: Vec2[] = [...Array.from({ length: n }, (_, k): Vec2 => [reach + (bend - reach) * k / n, cheek]), ...Array.from({ length: 11 }, (_, k): Vec2 => {
    const a = -Math.PI / 2 - (Math.PI / 2 - turn) * k / 10
    return [bend + RIM_BEND * Math.cos(a), aside + RIM_BEND * Math.sin(a)]
  })]
  const round = Array.from({ length: 55 }, (_, k): Vec2 => { const a = turn + (Math.PI - turn) * 2 * (k + 1) / 56; return [RIM_RADIUS * Math.cos(a), RIM_RADIUS * Math.sin(a)] })
  return {
    coping: [...left, ...round, ...left.map(([a, s]): Vec2 => [a, -s]).reverse()],
    half: along => along >= bend ? width / 2 : aside - Math.sqrt((RIM_BEND + CHANNEL_SIDE / 2) ** 2 - (bend - Math.max(along, bend - RIM_BEND)) ** 2),
  }
}

/** How deep the bowl's dish lies under the gutter's bed at a radius: it runs on from the rim without a crease. */
export function bowlDepth(radius: number): number {
  const flat = 0.2, bend = (SILL_RADIUS - flat) * 1.015, upright = (r: number) => Math.sqrt(Math.max(0, 1 - ((r - flat) / bend) ** 2)), edge = upright(SILL_RADIUS)
  return radius < flat ? 0.149 - 0.005 * radius / flat : SILL_DEPTH + 0.094 * Math.max(0, upright(radius) - edge) / (1 - edge)
}

/** Where a strand of the gutter, `side` of its half width off the middle, leaves a circle about the tower. */
export function mouthAt({ half }: SourcePlan, radius: number, side: number, tuck: number): Vec2 {
  let along = radius
  for (let k = 0; k < 12; k++) along = Math.sqrt(radius ** 2 - Math.min(radius * 0.95, side * (half(along) + tuck)) ** 2)
  return [along, side * (half(along) + tuck)]
}

/** Where the bowl's water passes into its gutter: over a sunken sill, on one level with it. */
export function sourceMouth(layout: GardenLayout): { x: number; y: number; z: number } {
  const { source } = layout
  return { x: source.tower[0] + source.direction[0] * BOWL_RADIUS, y: source.tower[1] + source.direction[1] * BOWL_RADIUS, z: source.lipZ }
}

/** The coping of the source bowl: a full rim round the back that sinks and thins into the gutter's cheeks. */
function sourceCoping({ coping }: SourcePlan, width: number, place: (along: number, side: number, z: number) => Vec3): THREE.BufferGeometry {
  const rim = smoothProfile([[0.413, -SILL_DEPTH], [0.426, 0.02], [0.43, 0.1], [0.428, 0.148], [0.413, 0.172], [0.394, 0.176], [0.376, 0.164], [0.368, 0.13], [0.362, 0.04], [0.35, -SILL_DEPTH]], 36)
    .map(([r, z]): [number, number] => [RIM_RADIUS - r, z])
  /** A channel's cheek and the edge under it (channelSection), the outside first, about the coping's middle. */
  const cheek = (past: number): [number, number][] => {
    const { pinch, wall, side, inset } = endShape(past, SOURCE_FLARE)
    const inner = CHANNEL_SIDE / 2 + pinch * width / 2 - inset, outer = CHANNEL_SIDE / 2 - side + inset, r = (inner - outer) / 2, top = wall - inset - r, foot = 0.075, low = inset - CHANNEL_BOTTOM + foot, under = Math.acos((foot - 2 * r) / foot), hem = Math.max(-SILL_DEPTH, low - foot * Math.sin(under) + 0.002)
    return [
      ...arcPoints(outer + foot, low, foot, -Math.PI + under, -Math.PI, 5),
      ...Array.from({ length: 3 }, (_, k): [number, number] => [outer, low + (top - low) * (k + 1) / 4]),
      ...arcPoints(outer + r, top, r, Math.PI, 0, 18),
      ...Array.from({ length: 9 }, (_, k): [number, number] => [inner, top - (top - hem) * (k + 1) / 9]),
    ]
  }
  const points = coping.map(([along, side]) => place(along, side, 0)), heading = tangents(points), walked = [0]
  for (let i = 1; i < points.length; i++) walked.push(walked[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]))
  // By the end of the bend it is all rim, before it begins still a cheek.
  const [reach] = coping[0], total = walked[walked.length - 1], bent = coping.findIndex(([along, side]) => Math.hypot(along, side) < RIM_RADIUS + 1e-6), swell = walked[bent], from = Math.max(0, swell - 0.17)
  const stations = points.map((at, i): Station => {
    const back = Math.min(walked[i], total - walked[i]), x = Math.min(1, Math.max(0, (back - from) / (swell - from))), w = x * x * (3 - 2 * x)
    return { at, tangent: heading[i], section: cheek(-back).map(([side, up], k): [number, number] => [side + (rim[k][0] - side) * w, up + (rim[k][1] - up) * w]).reverse() }
  })
  const nose = (side: number, tangent: Vec2) => NOSE_ROWS.map((s): Station => ({ at: place(reach + NOSE * s, side, -endShape(NOSE * s, 1).drop), tangent, section: cheek(NOSE * s).reverse() }))
  return loft([...nose(coping[0][1], heading[0]).reverse(), ...stations, ...nose(-coping[0][1], heading[heading.length - 1])], true)
}

/** Points across the gutter's floor, as shares of its half width. */
const SILL_SIDES = Array.from({ length: 17 }, (_, k) => 1 - k / 8)

/** The bowl's dish, hung from the very points of its rim and of the gutter's sill: no seam gapes or flickers between them. */
function sourceDish(plan: SourcePlan, place: (along: number, side: number, z: number) => Vec3): THREE.BufferGeometry {
  const sill = SILL_SIDES.slice().reverse().map(side => mouthAt(plan, SILL_RADIUS, side, 0)), corner = Math.atan2(sill[sill.length - 1][1], sill[sill.length - 1][0]) + 0.02
  const rim = plan.coping.filter(([along, side]) => Math.hypot(along, side) < RIM_RADIUS + 1e-6 && Math.abs(Math.atan2(side, along)) > corner)
  const edge = [...sill, ...rim.map(([along, side]): Vec2 => [along * SILL_RADIUS / RIM_RADIUS, side * SILL_RADIUS / RIM_RADIUS])]
  return tube([1, 0.998, 0.99, 0.97, 0.93, 0.87, 0.79, 0.7, 0.62, 0.5, 0.25, 0].flatMap(s => edge.flatMap(([along, side]) => place(along * s, side * s, -bowlDepth(s * SILL_RADIUS)))), edge.length)
}

/** The gutter's floor: it rises out of the dish in a round sill, narrows between the cheeks and curls over at the lip. */
function sourceFloor(plan: SourcePlan, place: (along: number, side: number, z: number) => Vec3): THREE.BufferGeometry {
  const [[reach]] = plan.coping, round = 0.036, tuck = 0.012, sides = SILL_SIDES, rings: Vec3[][] = []
  const row = (along: (side: number) => number, half: (along: number) => number, cove: number, bed: number, low: number, outer: number): void => {
    // Underneath, the floor follows the round foot of the cheeks (channelSection), a hair proud of it.
    const foot = 0.075, under = (side: number) => low - 0.0015 + foot - Math.sqrt(foot ** 2 - Math.min(foot, Math.max(0, side - outer + foot)) ** 2)
    const edge = along(1), wall = half(edge), curve = arcPoints(wall - cove, bed + cove, cove, 0, -Math.PI / 2, 4)
    const across = (side: number, reach: (half: number) => number, z: number) => { const at = along(side); return place(at, side * reach(half(at)), z) }
    rings.push([
      ...sides.slice().reverse().map(side => across(side, h => h + tuck, under(Math.abs(side) * (half(along(side)) + tuck)))),
      place(edge, wall + tuck, bed + cove), ...curve.map(([side, z]) => place(edge, side, z)),
      ...sides.slice(1, -1).map(side => across(side, h => h - cove, bed)),
      ...curve.reverse().map(([side, z]) => place(edge, -side, z)), place(edge, -wall - tuck, bed + cove),
    ])
  }
  // Round where it meets the dish, straight across from a hand's breadth on.
  const square = Math.min(SILL_RADIUS + 0.08, reach), fronts = new Map(sides.map(side => [side, mouthAt(plan, SILL_RADIUS, side, 0)[0]]))
  for (const [d, s] of [...[0, 0.02, 0.08, 0.2, 0.36, 0.58, 0.8, 1].map(s => [s * round, 0]), [round, 1]]) {
    row(side => { const from = fronts.get(side)! + d; return from + (square - from) * s }, plan.half, 0.012 + 0.023 * s, -SILL_DEPTH * rounding(d / round), -CHANNEL_BOTTOM, plan.half(SILL_RADIUS) + CHANNEL_SIDE)
  }
  const steps = Math.ceil((reach - square) / 0.05)
  for (const at of [...Array.from({ length: steps }, (_, k) => square + (reach - square) * (k + 1) / steps), ...NOSE_ROWS.map(s => reach + NOSE * s)]) {
    const { pinch, side, inset, drop } = endShape(at - reach, SOURCE_FLARE)
    row(() => at, () => plan.half(at) * (1 - pinch) + inset, 0.035 - inset, -drop - inset, inset - drop - CHANNEL_BOTTOM, plan.half(at) + side - inset)
  }
  const last = rings[rings.length - 1], [a, b] = [last[0], last[sides.length - 1]], across = Math.hypot(b[0] - a[0], b[1] - a[1]), tangent: Vec2 = [(b[1] - a[1]) / across, (a[0] - b[0]) / across]
  const section = last.map(([x, y, z]): [number, number] => [(y - a[1]) * tangent[0] - (x - a[0]) * tangent[1], z - a[2]])
  return joined([tube(rings.flat(2), last.length), lid({ at: a, tangent, section }, true)])
}

function clean(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const result = geometry.index ? geometry.toNonIndexed() : geometry
  for (const name of Object.keys(result.attributes)) if (name !== 'position' && name !== 'normal') result.deleteAttribute(name)
  return result
}

/** Critical depth over a broad crest carrying `q` m³/s across `width` m. */
export function criticalDepth(q: number, width: number): number {
  return Math.pow(Math.max(0, q) / (1.705 * Math.max(0.05, width)), 2 / 3)
}

/** Half-width of a channel's water, bucket trough or chute. */
const channelHalf = (layout: GardenLayout, edge: Edge) => (edge.kind === 'lift' ? layout.lifts[edge.lift!].width * 0.9 : edge.width) / 2

/**
 * What carries the channels: slim columns standing on the ground or on a
 * wall, joined by shallow arches along straight runs, and small corbels
 * where a channel winds close around a tower.
 */
function channelSupports(layout: GardenLayout, ground: (x: number, y: number) => number): THREE.BufferGeometry[] {
  const parts: THREE.BufferGeometry[] = []
  const channels = layout.edges.filter(edge => edge.path && edge.kind !== 'siphon')
  const samples = channels.map(edge => resample(edge.path!, 0.1))
  const solid = (region: Region): Region => ({ outer: region.outer, holes: [] })
  /** Top of whatever a column at (x, y) could stand on, or null over water and machinery. */
  const footing = (x: number, y: number): number | null => {
    for (const lift of layout.lifts) {
      const l = Math.hypot(...lift.direction) || 1, dx = x - lift.center[0], dy = y - lift.center[1]
      const along = (dx * lift.direction[0] + dy * lift.direction[1]) / l, side = Math.abs(-dx * lift.direction[1] + dy * lift.direction[0]) / l
      if (lift.kind === 'screw' ? along > -0.4 && along < (lift.length ?? 4) && side < lift.radius + 0.2 : Math.abs(along) < lift.radius + 0.1 && side < lift.width / 2 + 0.6) return null
    }
    let bottom = ground(x, y), over = -1
    for (const vessel of layout.vessels) if (vessel.top > bottom && vessel.footprint.some(region => regionContains(solid(region), [x, y]))) { bottom = vessel.top; over = vessel.index }
    if (over >= 0 && ![[0, 0], [0.07, 0], [-0.07, 0], [0, 0.07], [0, -0.07]].every(([dx, dy]) => layout.vessels[over].walls.some(region => regionContains(region, [x + dx, y + dy])))) return null
    return bottom
  }
  channels.forEach((edge, c) => {
    const points = samples[c], tangent = tangents(points), half = channelHalf(layout, edge) + CHANNEL_SIDE
    const passesBelow = (i: number, x: number, y: number, z: number) => samples.some((other, o) => other.some((point, k) =>
      (o !== c || Math.abs(k - i) >= 25) && point[2] < z && Math.hypot(point[0] - x, point[1] - y) < channelHalf(layout, channels[o]) + 0.14))
    let since = 0.55, previous: { i: number; x: number; y: number; top: number; bottom: number } | null = null, braced = 0.5
    for (let i = 1; i < points.length - 1; i++) {
      const step = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1])
      since += step; braced += step
      const [x, y, z] = points[i], [tx, ty] = tangent[i], top = z - CHANNEL_BOTTOM
      // A wall right beside the channel, and tall enough: rest on a corbel.
      const hold = [1, -1].map(side => {
        for (let gap = 0.02; gap < 0.3; gap += 0.05) {
          const at: Vec2 = [x - ty * side * (half + gap), y + tx * side * (half + gap)]
          if (layout.vessels.some(vessel => vessel.top > top - 0.05 && vessel.footprint.some(region => regionContains(solid(region), at)))) return { side, gap }
        }
        return null
      }).find(Boolean)
      if (hold) {
        since = Math.min(since, 0.9); previous = null
        if (braced < 0.68) continue
        braced = 0
        const out: Vec2 = [ty * hold.side, -tx * hold.side], root = half + hold.gap + 0.06, reach = root + half * 0.55
        const curve: [number, number][] = [[0, top + 0.01], [0, top - 0.3]]
        for (let k = 1; k <= 8; k++) { const a = k / 8 * Math.PI / 2; curve.push([reach * Math.sin(a), top - 0.035 - 0.265 * Math.cos(a)]) }
        curve.push([reach, top + 0.01])
        parts.push(web([x - out[0] * root, y - out[1] * root], out, curve.reverse(), 0.075))
        continue
      }
      braced = 0.5
      const last = i === points.length - 4 && since > 0.8
      if (since < 1.45 && !last) continue
      const bottom = footing(x, y)
      if (bottom === null || passesBelow(i, x, y, top - 0.05)) continue
      if (top - bottom < 0.1) { since = 0; previous = null; continue }
      parts.push(column(x, y, bottom, top))
      // Two columns in one straight run carry an arch.
      if (previous) {
        const dx = x - previous.x, dy = y - previous.y, span = Math.hypot(dx, dy), ux = dx / span, uy = dy / span
        const straight = points.slice(previous.i, i).every(point => Math.abs(-(point[0] - previous!.x) * uy + (point[1] - previous!.y) * ux) < 0.02)
        const rise = Math.min(0.46, span * 0.3), low = Math.min(top, previous.top) - rise - 0.05
        if (straight && span < 2.4 && low > Math.max(bottom, previous.bottom) + 0.25) {
          const a0 = previous.top + 0.01, a1 = top + 0.01, outline: [number, number][] = [[0, a0], [0, low]]
          for (let k = 0; k <= 16; k++) { const a = Math.PI * (1 - k / 16), r = span / 2 - 0.045; outline.push([span / 2 + Math.cos(a) * r, low + Math.sin(a) * rise]) }
          outline.push([span, low], [span, a1])
          parts.push(web([previous.x, previous.y], [ux, uy], outline.reverse(), 0.085))
        }
      }
      since = 0
      previous = { i, x, y, top, bottom }
    }
  })
  return parts
}

/**
 * The ceramic, brass and soil of a garden. `ground` gives the terrain's
 * height, for whatever stands on it (default: a flat lawn).
 */
export function buildGardenSolids(layout: GardenLayout, ground: (x: number, y: number) => number = () => 0): GardenSolids {
  const walls: THREE.BufferGeometry[] = []
  const floors: THREE.BufferGeometry[] = []
  const trim: THREE.BufferGeometry[] = []
  const soil: THREE.BufferGeometry[] = []
  for (const vessel of layout.vessels) {
    const { spec } = vessel
    // Rim, maze walls and islands: one continuous cast. Only the rim's outer
    // face goes down to the ground, all behind it ends just under the beds:
    // spouts face the opening view, and their jambs, buried but seen exactly
    // edge-on, drew hairlines across whatever stands before them.
    const outline = polygon(spec.outline), behind = regions(offset(outline, spec.rimWidth / 2 - 0.038))
    const foot = (at: Vec2) => behind.some(region => regionContains(region, at)) ? vessel.baseFloor - 0.1 : FOOTING
    for (const region of vessel.walls) walls.push(castSolid(region, wallProfile(FOOTING, vessel.top), spec.floor, foot))
    // The rim is open where the water leaves; a recessed panel closes it
    // below the gutter.
    for (const opening of [...spec.spouts, ...(spec.chutes ?? [])]) {
      const l = Math.hypot(...opening.direction) || 1, u: Vec2 = [opening.direction[0] / l, opening.direction[1] / l], v: Vec2 = [-u[1], u[0]]
      const recess = spec.rimWidth / 2 - 0.018
      // Its sides, hidden in the rim, close in towards the back: not in line with the view either.
      const corner = (a: number, b: number): Vec2 => {
        const side = b * (opening.width / 2 + 0.03 + 0.04 * a)
        return [opening.at[0] + u[0] * a * spec.rimWidth + v[0] * side, opening.at[1] + u[1] * a * spec.rimWidth + v[1] * side]
      }
      const gap = polygon([corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)])
      for (const region of regions(difference(intersection(gap, offset(outline, recess)), offset(outline, -recess)))) {
        walls.push(castSolid(region, panelProfile(FOOTING, spec.floor + opening.crest - 0.02)))
      }
    }
    // Beds: the full interior at the lowest level, raised terraces for upper
    // pools. Each terrace edge is a clean step the water pours over.
    for (const region of vessel.interior) floors.push(flat(region, vessel.baseFloor))
    for (const pool of layout.pools.filter(p => p.vessel === vessel.index)) {
      if (pool.floor > vessel.baseFloor + 0.001) {
        for (const region of regions(offset(shapeOf(pool.region), 0.045))) floors.push(slab(region, vessel.baseFloor, pool.floor))
      }
    }
    // A planted island: a slim ring holding a low cushion of soil. Trees set
    // on an island get a bed as wide as it allows.
    const beds: { at: Vec2; r: number }[] = spec.planters.map(at => ({ at, r: 0.29 }))
    for (const { kind, at, z } of layout.design.plants) {
      if (z === undefined || Math.abs(z - vessel.top) > 0.15 || kind === 'lotus' || kind === 'lantern' || kind === 'stones') continue
      if (spec.planters.some(other => Math.hypot(other[0] - at[0], other[1] - at[1]) < 0.4)) continue
      const fits = (r: number) => Array.from({ length: 24 }, (_, i) => i / 24 * Math.PI * 2).every(a => vessel.walls.some(region => regionContains(region, [at[0] + Math.cos(a) * r, at[1] + Math.sin(a) * r])))
      let r = 0.8
      while (r > 0.16 && !fits(r + 0.13)) r -= 0.03
      if (r > 0.16) beds.push({ at, r })
    }
    for (const { at, r } of beds) {
      trim.push(turned([[r, vessel.top - 0.03], [r + 0.045, vessel.top - 0.03], [r + 0.055, vessel.top + 0.012], [r + 0.048, vessel.top + 0.034], [r + 0.03, vessel.top + 0.042], [r + 0.012, vessel.top + 0.034], [r + 0.004, vessel.top + 0.01], [r, vessel.top - 0.03]], at[0], at[1], 48))
      const rise = 0.03 + r * 0.05
      soil.push(turned([[r + 0.01, vessel.top + 0.008], [r * 0.7, vessel.top + rise * 0.7], [r * 0.3, vessel.top + rise * 0.96], [0, vessel.top + rise]], at[0], at[1], 32))
    }
  }
  // Spouts and chutes leave through the rim as one gutter; noria and screw
  // troughs start behind a back wall beside their machine.
  const brass: THREE.BufferGeometry[] = [], openings: THREE.BufferGeometry[] = []
  for (const edge of layout.edges) {
    const half = channelHalf(layout, edge)
    if (edge.kind === 'spout' || edge.kind === 'chute') {
      // It starts a hair proud of the rim's inner face.
      const start: Vec3 = [edge.lipStart![0] - edge.normal[0] * 0.008, edge.lipStart![1] - edge.normal[1] * 0.008, edge.crest], end: Vec3 = [...edge.lipEnd!, edge.crest]
      const rim = layout.vessels[layout.pools[edge.a].vessel].spec.rimWidth
      const run = edge.path ? [...resample([start, edge.path[0]], 0.1).slice(0, -1), ...resample(edge.path, 0.1)] : resample([start, end], 0.06)
      // Its bed eases up from the pool's floor, starting a hair below it.
      const sill = THREE.MathUtils.clamp(edge.crest - layout.pools[edge.a].floor + 0.003, 0.012, 0.045)
      trim.push(channel(run, half, { embedded: rim + 0.01, sill }))
    } else if (edge.kind === 'lift') trim.push(channel(resample(edge.path!, 0.1), half, { closed: true }))
  }
  trim.push(...channelSupports(layout, ground))
  // Siphons: a turned ceramic bell over the intake and a brass pipe with
  // proper elbows down to the mouth.
  for (const siphon of layout.siphons) {
    const edge = layout.edges[siphon.edge], floor = layout.pools[siphon.pool].floor
    const r = siphon.diameter / 2, [x, y] = siphon.at, crown = edge.trigger! + 0.1, bore = r * 0.55
    trim.push(turned(smoothProfile([
      [r * 1.95, floor + 0.035], [r * 2.16, floor + 0.045], [r * 2.12, floor + 0.09], [r * 1.96, floor + (crown - floor) * 0.35], [r * 1.86, floor + (crown - floor) * 0.72],
      [r * 1.62, crown], [r * 1.1, crown + r * 0.55], [r * 0.74, crown + r * 0.86], [r * 0.66, crown + r * 1.15],
    ], 40), x, y, 48))
    const path = [[x, y, crown + r * 0.9] as Vec3, ...siphon.path.slice(1)]
    const run = bent(path, 0.3), mouth = path[path.length - 1], last = run.length - 1
    // The mouth opens slightly, like a horn.
    run.push(run[last].clone())
    run[last].addScaledVector(new THREE.Vector3(0, 0, 1), 0.09)
    brass.push(pipe(run, i => i === run.length - 1 ? bore * 1.16 : bore))
    const collar = (z: number, radius: number) => brass.push(turned([[radius * 0.9, z - 0.028], [radius, z - 0.022], [radius * 1.03, z], [radius, z + 0.022], [radius * 0.9, z + 0.028]], x, y, 32))
    collar(crown + r * 1.17, bore * 1.45)
    const lip = new THREE.TorusGeometry(bore * 1.18, 0.012, 10, 32)
    lip.translate(mouth[0], mouth[1], mouth[2])
    brass.push(clean(lip))
    // Slender rings where the straight lengths meet the elbows.
    for (let i = 1; i + 1 < path.length; i++) for (const other of [path[i - 1], path[i + 1]]) {
      const to = new THREE.Vector3(...other).sub(new THREE.Vector3(...path[i])), length = to.length()
      if (length < 0.7) continue
      const ring = new THREE.TorusGeometry(bore * 1.03, 0.013, 8, 28)
      ring.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), to.normalize()))
      ring.translate(path[i][0] + to.x * 0.3, path[i][1] + to.y * 0.3, path[i][2] + to.z * 0.3)
      brass.push(clean(ring))
    }
    const hole = new THREE.CircleGeometry(bore * 1.1, 24)
    hole.rotateX(Math.PI)
    hole.translate(mouth[0], mouth[1], mouth[2] + 0.01)
    openings.push(clean(hole))
  }
  // Source: a tapered pier that opens into a bowl. Water wells up in it and
  // leaves by a gutter let into its rim. Its plinth is set level into the slope:
  // it fills the hole in the lawn from the lowest ground round it to the highest.
  const { source } = layout, [tx, ty] = source.tower, [ux, uy] = source.direction, lip = source.lipZ, neck = lip - 0.4
  const around = Array.from({ length: 24 }, (_, k) => k / 12 * Math.PI).map(a => ground(tx + Math.cos(a) * PLINTH_RADIUS, ty + Math.sin(a) * PLINTH_RADIUS))
  const foot = Math.min(...around, lip - 0.7), base = Math.min(Math.max(foot, ...around) + 0.03, neck - 0.2)
  trim.push(turned([
    [PLINTH_RADIUS + 0.004, foot - 0.2], [PLINTH_RADIUS, base], ...arcPoints(PLINTH_RADIUS - 0.022, base + 0.012, 0.022, 0, Math.PI / 2, 5), [0.29, base + 0.037],
    ...smoothProfile([[0.274, base + 0.045], [0.25, base + 0.1], [0.23, base + (neck - base) * 0.45], [0.19, neck - 0.06], [0.176, neck], [0.2, neck + 0.05], [0.285, neck + 0.15], [0.37, neck + 0.27], [0.413, lip - 0.045]], 44),
  ], tx, ty, 56))
  const plan = sourcePlan(source), place = (along: number, side: number, z: number): Vec3 => [tx + ux * along - uy * side, ty + uy * along + ux * side, lip + z]
  trim.push(sourceCoping(plan, source.width, place), sourceFloor(plan, place), sourceDish(plan, place))
  // It never runs dry: with the supply off, water still stands up to the sill.
  const bowl = new THREE.CircleGeometry(SILL_RADIUS + 0.03, 48)
  bowl.translate(tx, ty, lip - 0.004)
  // Drains: a brass ring and a dark throat on the trough floor.
  for (const edge of layout.edges) if (edge.kind === 'drain') {
    const [x, y] = edge.points[0]
    const floor = layout.pools[edge.a].floor
    const ring = new THREE.TorusGeometry(0.15, 0.026, 12, 40)
    ring.translate(x, y, floor + 0.012)
    brass.push(clean(ring))
    const hole = new THREE.CircleGeometry(0.14, 40)
    hole.translate(x, y, floor + 0.004)
    openings.push(clean(hole))
    for (let bar = -2; bar <= 2; bar++) {
      const grate = new THREE.BoxGeometry(0.02, 0.26 * Math.cos(Math.asin(bar * 0.05 / 0.14)), 0.012)
      grate.translate(x + bar * 0.05, y, floor + 0.01)
      brass.push(clean(grate))
    }
  }
  const merge = (list: THREE.BufferGeometry[]) => {
    // A garden without a part still needs a drawable (empty) mesh.
    if (!list.length) list.push(clean(new THREE.CircleGeometry(1e-4, 3)))
    const merged = mergeGeometries(list, false)!
    list.forEach(geometry => geometry.dispose())
    merged.computeBoundingBox(); merged.computeBoundingSphere()
    return merged
  }
  return {
    walls: merge(walls), beds: merge(floors), trim: merge(trim),
    planterSoil: soil.length ? merge(soil) : null,
    brass: merge(brass), openings: merge(openings), bowl: clean(bowl),
  }
}
