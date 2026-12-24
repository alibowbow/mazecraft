import { difference, offset, polygon, regionArea, regions, soften, strokes, union, type Polyline, type Ring, type Vec2 } from './polygon'
import {
  arc, circle, elbow, filleted, latticeRim, meander, NORIA_CLEARANCE, NORIA_TROUGH_DROP, roundBasin, roundedRect, SOURCE_THROW, source, windOut,
  type Cell, type GardenDesign, type GardenId, type LandscapeSpec, type ScoopSpec, type SillSpec, type Vec3, type VesselSpec,
} from './designs'

/**
 * The six gardens of the collection. Each has one idea, one silhouette and
 * its own machine, and is composed for the opening view:
 *
 * - atelier: a porcelain court. One corridor winds into a tree at the heart
 *   of a square and out again; a canal, a noria and a spiral close the walk.
 * - cascade: rice terraces down a hillside. A wide veil, a rain chain, a
 *   knocking tube, a second veil and the long breath of a siphon.
 * - split: twin spirals. A mirrored garden where one spring becomes two
 *   streams that meet again in a mirror pool.
 * - serpentine: a ribbon of water. A brook meanders down the lawn; a screw
 *   lifts it onto a flume that flies back across its own bends.
 * - garden: a lotus mandala. Three tiers of rings spread from a central
 *   fountain into a moat with a petalled rim.
 * - domino: a chain reaction. A bucket hauls up its own sluice, the flood
 *   topples a run of dominoes, rocks a seesaw and runs down two flights of
 *   pails; a siphon ends it, and the bucket has begun to fill again.
 */

const TAU = Math.PI * 2
/** Slim ceramic, thick enough to seal on the simulation grid. */
const THIN_WALL = 0.22
const THIN_RIM = 0.34
/** Heading of the opening view: the plan direction that faces the viewer. */
const VIEW_TURN = Math.atan2(0.85, 1.05)

// ---------------------------------------------------------------------------
// Curves

/** A smooth curve through the given points (centripetal Catmull–Rom). */
export function spline<T extends readonly number[]>(points: readonly T[], closed = false, step = 0.07): T[] {
  const n = points.length, result: number[][] = []
  const at = (i: number): readonly number[] => closed ? points[(i + n) % n]
    : i < 0 ? points[0].map((v, k) => 2 * v - points[1][k]) : i >= n ? points[n - 1].map((v, k) => 2 * v - points[n - 2][k]) : points[i]
  const gap = (a: readonly number[], b: readonly number[]) => Math.sqrt(Math.hypot(...a.map((v, k) => v - b[k]))) || 1e-3
  const spans = closed ? n : n - 1
  for (let i = 0; i < spans; i++) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)]
    const t1 = gap(p0, p1), t2 = t1 + gap(p1, p2), t3 = t2 + gap(p2, p3)
    const count = Math.max(2, Math.ceil(Math.hypot(...p1.map((v, k) => v - p2[k])) / step))
    for (let s = 0; s < count; s++) {
      const t = t1 + (t2 - t1) * s / count
      result.push(p1.map((_, k) => {
        const a1 = (t1 - t) / t1 * p0[k] + t / t1 * p1[k]
        const a2 = (t2 - t) / (t2 - t1) * p1[k] + (t - t1) / (t2 - t1) * p2[k]
        const a3 = (t3 - t) / (t3 - t2) * p2[k] + (t - t2) / (t3 - t2) * p3[k]
        const b1 = (t2 - t) / t2 * a1 + t / t2 * a2, b2 = (t3 - t) / (t3 - t1) * a2 + (t - t1) / (t3 - t1) * a3
        return (t2 - t) / (t2 - t1) * b1 + (t - t1) / (t2 - t1) * b2
      }))
    }
  }
  if (!closed) result.push([...points[n - 1]])
  return result as unknown as T[]
}

/** An ellipse whose radius swells with a few low harmonics: [order, share, phase]. */
function blob(cx: number, cy: number, rx: number, ry: number, waves: [number, number, number][] = []): Ring {
  const count = Math.max(72, Math.ceil(Math.max(rx, ry) * 48))
  return Array.from({ length: count }, (_, i) => {
    const a = i / count * TAU
    const swell = waves.reduce((sum, [order, share, phase]) => sum + share * Math.cos(order * a + phase), 1)
    return [cx + Math.cos(a) * rx * swell, cy + Math.sin(a) * ry * swell] as Vec2
  })
}

const polar = ([cx, cy]: Vec2, radius: number, angle: number): Vec2 => [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]

/** Where the ray from `from` along `direction` leaves a closed ring. */
function rimPoint(ring: Ring, from: Vec2, direction: Vec2): Vec2 {
  let best = Infinity
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j], ex = ring[i][0] - ax, ey = ring[i][1] - ay
    const cross = direction[0] * ey - direction[1] * ex
    if (Math.abs(cross) < 1e-9) continue
    const t = ((ax - from[0]) * ey - (ay - from[1]) * ex) / cross, s = ((ax - from[0]) * direction[1] - (ay - from[1]) * direction[0]) / cross
    if (t > 1e-6 && s >= 0 && s <= 1 && t < best) best = t
  }
  return [from[0] + direction[0] * best, from[1] + direction[1] * best]
}

/** A closed rim around a centreline: the outline of a stream. */
function streamRim(line: readonly Vec2[], half: number): Ring {
  const normals = line.map((_, i) => {
    const a = line[Math.max(0, i - 1)], b = line[Math.min(line.length - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1])
    return [-(b[1] - a[1]) / l, (b[0] - a[0]) / l] as Vec2
  })
  // Round the head, but keep it broad enough for the spout above, and the corners of the mouth a little.
  let length = 0
  const walked = line.map((p, i) => (length += i ? Math.hypot(p[0] - line[i - 1][0], p[1] - line[i - 1][1]) : 0))
  const corner = (d: number, r: number) => d >= r ? half : half - r + Math.sqrt(Math.max(0, r * r - (r - d) ** 2))
  const width = walked.map(d => Math.min(corner(d, half * 0.65), corner(length - d, half * 0.36)))
  const left = line.map(([x, y], i) => [x + normals[i][0] * width[i], y + normals[i][1] * width[i]] as Vec2)
  const right = line.map(([x, y], i) => [x - normals[i][0] * width[i], y - normals[i][1] * width[i]] as Vec2)
  return [...right, ...left.reverse()]
}

/** A weir straight across a stream at sample `i` of its centreline. */
function acrossStream(line: readonly Vec2[], i: number, half: number): Vec2[] {
  const [ax, ay] = line[i - 1], [bx, by] = line[i + 1], l = Math.hypot(bx - ax, by - ay), [x, y] = line[i]
  const nx = -(by - ay) / l * half, ny = (bx - ax) / l * half
  return [[x - nx, y - ny], [x + nx, y + ny]]
}

/** Cut `below` back to where `above` stands, so terraces nest instead of overlapping. */
function nestled(below: Ring, above: Ring): Ring {
  const cut = regions(soften(difference(polygon(below), offset(polygon(above), THIN_RIM * 0.8)), 0, 0.28))
  return cut.reduce((a, b) => regionArea(b) > regionArea(a) ? b : a).outer
}

/** Give a plan path the height of a fall from `z0` to `z1`, steady or through `zKnee` at the share `knee` of its length. */
function falling(points: readonly Vec2[], z0: number, z1: number, knee = 0.5, zKnee = (z0 + z1) / 2): Vec3[] {
  let length = 0
  const walked = points.map((p, k) => (length += k ? Math.hypot(p[0] - points[k - 1][0], p[1] - points[k - 1][1]) : 0))
  return points.map(([x, y], k) => {
    const t = walked[k] / length
    return [x, y, t < knee ? z0 + (zKnee - z0) * t / knee : zKnee + (z1 - zKnee) * (t - knee) / (1 - knee)] as Vec3
  })
}

/** Turn a whole design about the origin, so that its front (−y) faces `angle`. */
function turned(design: GardenDesign, angle: number): GardenDesign {
  const c = Math.cos(angle), s = Math.sin(angle)
  const p2 = ([x, y]: Vec2): Vec2 => [x * c - y * s, x * s + y * c]
  const p3 = ([x, y, z]: Vec3): Vec3 => [x * c - y * s, x * s + y * c, z]
  const ring = (points: readonly Vec2[]) => points.map(p2)
  const { source: spring, landscape } = design
  return {
    ...design,
    vessels: design.vessels.map(vessel => ({
      ...vessel, outline: ring(vessel.outline), islands: vessel.islands.map(ring), planters: ring(vessel.planters),
      walls: vessel.walls.map(wall => ({ ...wall, points: ring(wall.points) })),
      sills: vessel.sills.map(sill => ({ ...sill, points: ring(sill.points) })),
      spouts: vessel.spouts.map(spout => ({ ...spout, at: p2(spout.at), direction: p2(spout.direction) })),
      floors: vessel.floors.map(floor => ({ ...floor, seed: p2(floor.seed) })),
      chutes: vessel.chutes?.map(chute => ({ ...chute, at: p2(chute.at), direction: p2(chute.direction), path: chute.path.map(p3) })),
      lifts: vessel.lifts?.map(lift => ({ ...lift, center: p2(lift.center), direction: p2(lift.direction), path: lift.path.map(p3) })),
      siphons: vessel.siphons?.map(siphon => ({ ...siphon, at: p2(siphon.at), path: siphon.path.map(p3) })),
      drain: vessel.drain && { ...vessel.drain, at: p2(vessel.drain.at) },
    })),
    source: { ...spring, tower: p2(spring.tower), lip: p2(spring.lip) },
    scoops: design.scoops?.map(scoop => ({ ...scoop, at: p2(scoop.at), direction: p2(scoop.direction) })),
    plants: design.plants.map(plant => ({ ...plant, at: p2(plant.at) })),
    landscape: landscape && {
      ...landscape, island: landscape.island && ring(landscape.island),
      mounds: landscape.mounds?.map(mound => ({ ...mound, at: p2(mound.at) })),
      patches: landscape.patches?.map(patch => ({ ...patch, outline: ring(patch.outline) })),
      paths: landscape.paths?.map(ring),
    },
  }
}

const basin = (spec: Partial<VesselSpec> & Pick<VesselSpec, 'name' | 'floor' | 'wallHeight' | 'outline'>): VesselSpec => ({
  wallWidth: THIN_WALL, rimWidth: THIN_RIM, walls: [], islands: [], sills: [], spouts: [], floors: [], planters: [], ...spec,
})

/** The pond a course ends in: a low rim, lotus, and the drain out of sight. */
function lotusPond(outline: Ring, at: Vec2, wallHeight = 0.42): VesselSpec {
  return basin({ name: 'receiving-basin', floor: 0.04, wallHeight, rimWidth: 0.3, outline, drain: { crest: 0.11, width: 2, at } })
}

// ---------------------------------------------------------------------------
// 1. Porcelain court

function atelier(): GardenDesign {
  const pitch = 1.12, cols = 6, rows = 6, origin: Vec2 = [-4.0, -1.45]
  const entry: Cell = { i: 0, j: 5 }, exit = { i: 5, j: 0, side: 'south' as const }
  // A double spiral: the corridor winds in to the tree and back out between
  // its own turns, so the water passes every wall twice.
  const maze = meander({ cols, rows, pitch, origin, seed: '', entry, exits: [exit], rooms: [{ i: 2, j: 2, w: 2, h: 2 }], corner: 0.42 },
    'E5 S4 W4 N2 E2 S1 E1 N2 W4 S4 E5')
  const route = maze.routes[0], floor = 1.45, height = 0.64, drop = 0.055
  const steps = [4, 8, 12, 16, 19, 23, 27, 32].filter(k => k < route.length)
  const crest = (k: number) => 0.32 - drop * k
  const spout = { at: maze.vertex(5, 0), direction: [0, -1] as Vec2 }, heart = maze.vertex(3, 3)
  // Off the middle of its cell: the rounded corner reaches in under the lip.
  const [sx, sy] = maze.center(entry), spring: Vec2 = [sx + 0.2, sy - 0.1]
  const court = basin({
    name: 'porcelain-court', floor, wallHeight: height, outline: latticeRim(maze, 0.95), walls: maze.walls,
    islands: [circle(heart[0], heart[1], 0.52, 72)],
    sills: steps.map((at, k) => ({ points: maze.sillBetween(route[at - 1], route[at]), crest: crest(k), wheel: k === 1 || k === 5 || k === 7 })),
    floors: steps.map((at, k) => ({ seed: maze.center(route[at]), offset: -drop * (k + 1) })),
    spouts: [{ ...spout, width: 0.6, crest: crest(steps.length), length: 0.7, device: 'tipper' }],
  })
  // The canal runs along the foot of the court; the noria closes its end.
  const canalY = origin[1] - 1.42, canalHalf = 0.8, radius = 1.6, hub = NORIA_CLEARANCE + radius
  const wheel: Vec2 = [-4.0, canalY], west = wheel[0] - radius - 0.55, east = spout.at[0] + 1.15
  const troughZ = hub + radius - NORIA_TROUGH_DROP, tower: Vec2 = [wheel[0], canalY - 3.05]
  const canal = basin({
    name: 'noria-canal', floor: 0.05, wallHeight: 0.5, outline: roundedRect((west + east) / 2, canalY, east - west, canalHalf * 2, 0.8),
    lifts: [{
      center: wheel, direction: [-1, 0], radius, hub, width: 0.5,
      path: [[wheel[0], canalY - 0.31, troughZ], [tower[0], tower[1] + 0.42, troughZ - 0.1]],
    }],
  })
  // The head tank feeds a spiral that winds once and a quarter round its
  // tower and leaves along the front lawn, on its own tangent.
  const cup = 0.62, cupFloor = troughZ - 0.88, top = cupFloor + 0.1, low = 0.72, turnRadius = 1.15
  const start = Math.PI, { bend, join } = windOut(tower, cup + 0.13, turnRadius, start, 1)
  const spiral = [...bend, ...arc(tower[0], tower[1], turnRadius, join, start + TAU * 1.25, 0.1).slice(1)]
  const pond: Vec2 = [tower[0] + 2.84, tower[1] - turnRadius + 0.1]
  const chute = falling([...spiral, [tower[0] + 0.7, tower[1] - turnRadius], [tower[0] + 1.42, tower[1] - turnRadius]], top, low)
  const tank = roundBasin('head-tank', tower, cup, cupFloor, 0.6, 0.24, {
    chutes: [{ at: polar(tower, cup, start), direction: [-1, 0], width: 0.5, crest: 0.1, path: chute }],
  })
  const pondRim = blob(pond[0], pond[1], 1.55, 1.2, [[2, 0.05, 0.6], [3, 0.05, 1.9]])
  return {
    id: 'atelier',
    vessels: [court, canal, tank, lotusPond(pondRim, [pond[0] + 0.6, pond[1]])],
    source: source(spring, [-1.7, 0.35], floor + height + 0.32),
    plants: [
      { kind: 'pine', at: heart, scale: 0.9, z: floor + height - 0.03 },
      { kind: 'lotus', at: [pond[0] + 0.35, pond[1] + 0.45], scale: 1, z: 0.18 },
      { kind: 'lotus', at: [pond[0] + 0.7, pond[1] - 0.4], scale: 0.8, z: 0.18 },
      { kind: 'maple', at: [4.4, -2.4], scale: 1.25 },
      { kind: 'cypress', at: [-2.8, 7.0], scale: 1.2 }, { kind: 'cypress', at: [-1.5, 7.3], scale: 1.45 }, { kind: 'cypress', at: [-0.2, 7.0], scale: 1.2 },
      { kind: 'lantern', at: [1.9, -5.0], scale: 1 },
      { kind: 'grass', at: [3.2, -5.0], scale: 1 }, { kind: 'grass', at: [-6.6, -5.0], scale: 0.9 },
      { kind: 'flowers', at: [2.6, -5.5], scale: 1 }, { kind: 'stones', at: [4.2, -4.2], scale: 0.9 },
      { kind: 'rosemary', at: [-6.4, 0.6], scale: 1.1 },
    ],
    landscape: { paths: [[[3.6, -6.4], [2.4, -6.3], [1.4, -5.6], [0.6, -4.6]]] },
  }
}

// ---------------------------------------------------------------------------
// 2. Rice terraces

function cascade(): GardenDesign {
  // Seen from the front: each terrace fills from one end, winds between two
  // fins and leaves at the other, so the falls swing from side to side.
  interface Terrace { c: Vec2; r: Vec2; floor: number; waves: [number, number, number][]; /** Flow towards +x or −x. */ way: 1 | -1 }
  const terraces: Terrace[] = [
    { c: [-0.35, 5.0], r: [2.55, 1.15], floor: 3.54, waves: [[2, 0.03, 0.4], [3, 0.05, 2.2]], way: -1 },
    { c: [0.2, 2.95], r: [2.95, 1.17], floor: 2.92, waves: [[3, 0.045, 0.2], [2, 0.03, 2]], way: 1 },
    { c: [-0.15, 0.85], r: [3.2, 1.17], floor: 2.3, waves: [[3, 0.05, 2.9], [2, 0.03, 1]], way: -1 },
    { c: [0.2, -1.35], r: [2.95, 1.2], floor: 1.3, waves: [[3, 0.045, 0], [2, 0.03, 0.4]], way: 1 },
  ]
  const height = 0.46
  let above: Ring | null = null
  const vessels = terraces.map(({ c, r, floor, waves, way }, level) => {
    const shape: Ring = blob(c[0], c[1], r[0], r[1], waves)
    const outline = above ? nestled(shape, above) : shape
    above = shape
    const fin = (x: number, from: 1 | -1, lean: number): Vec2[] => {
      const foot = rimPoint(outline, [c[0] + x, c[1]], [0, from]), tip = rimPoint(outline, [c[0] + x, c[1]], [0, -from])
      const reach = 0.7
      return spline([foot, [c[0] + x + lean * 0.5, (foot[1] + tip[1]) / 2], [c[0] + x + lean, tip[1] + from * reach]] as Vec2[])
    }
    const fins = [fin(-0.8 * way, 1, 0.34 * way), fin(0.72 * way, -1, 0.3 * way)]
    const sills = fins.map((line, k): SillSpec => {
      const tip = line[line.length - 1]
      return { points: [tip, rimPoint(outline, tip, [0, k ? 1 : -1])], crest: 0.15 - 0.06 * k, wheel: k === 1 && level !== 2 }
    })
    const lipX = c[0] + way * (r[0] - (level === 2 ? 1.6 : 1.3))
    const at = rimPoint(outline, [lipX, c[1]], [0, -1])
    return basin({
      name: `rice-terrace-${level + 1}`, floor, wallHeight: height, outline, walls: fins.map(points => ({ points })), sills,
      floors: [{ seed: c, offset: -0.06 }, { seed: [c[0] + way * (r[0] - 0.8), c[1]], offset: -0.12 }],
      spouts: [{
        at, direction: [0, -1], width: [1.15, 0.5, 0.62, 0.95][level], crest: 0.03, length: [0.42, 0.45, 0.6, 0.42][level],
        device: ([undefined, 'chain', 'tipper', undefined] as const)[level],
      }],
    })
  })
  // The last terrace is a cistern: a bell siphon gathers the stream and
  // lets it go in one long breath into the pond.
  const bell: Vec2 = [1.0, -3.6], cisternFloor = 0.66, cisternTop = cisternFloor + 0.5
  const cisternShape = blob(1.5, -3.55, 1.52, 1.04, [[2, 0.04, 0.5], [3, 0.04, 2.6]])
  const cistern = basin({
    name: 'siphon-cistern', floor: cisternFloor, wallHeight: 0.5, outline: nestled(cisternShape, above!),
    siphons: [{
      at: bell, trigger: 0.19, stop: 0.06, diameter: 0.4,
      path: [[...bell, cisternFloor + 0.05], [...bell, cisternTop + 0.16], [bell[0] - 0.2, bell[1] - 1.75, cisternTop + 0.16], [bell[0] - 0.2, bell[1] - 1.75, 0.66]],
    }],
  })
  const pond = nestled(blob(0.1, -5.4, 2.45, 1.14, [[2, 0.05, 2.6], [3, 0.05, 0.6]]), cisternShape)
  const landing: Vec2 = [terraces[0].c[0] + 1.3, terraces[0].c[1] + 0.1]
  return turned({
    id: 'cascade', vessels: [...vessels, cistern, lotusPond(pond, [-1.65, -5.6])],
    source: source(landing, [0.5, 1.9], 3.54 + height + 0.3, 0.42),
    plants: [
      { kind: 'pine', at: [-4.0, 5.4], scale: 1.5 }, { kind: 'maple', at: [4.9, 2.4], scale: 1.35 },
      { kind: 'pine', at: [4.9, -1.1], scale: 1.0 }, { kind: 'maple', at: [-5.0, 0.4], scale: 1.1 },
      { kind: 'lotus', at: [-1.3, -5.1], scale: 1.1, z: 0.18 }, { kind: 'lotus', at: [-0.4, -6.2], scale: 0.85, z: 0.18 },
      { kind: 'lantern', at: [4.2, -4.9], scale: 1 }, { kind: 'stones', at: [4.4, -3.0], scale: 1.0 },
      { kind: 'fern', at: [-2.0, -3.6], scale: 1.2 }, { kind: 'fern', at: [4.4, 0.8], scale: 1.0 }, { kind: 'grass', at: [-3.4, -4.0], scale: 1 },
      { kind: 'grass', at: [3.6, -6.5], scale: 1 }, { kind: 'stones', at: [-4.3, -2.4], scale: 1.1 }, { kind: 'flowers', at: [3.7, -5.6], scale: 0.9 },
    ],
    landscape: { hill: 0.75, paths: [[[4.6, -6.6], [4.9, -5.6], [5.2, -4.4], [5.2, -3.0]]] },
  }, VIEW_TURN)
}

// ---------------------------------------------------------------------------
// 3. Twin spirals

function split(): GardenDesign {
  const topFloor = 2.75, topRim = blob(0, 4.55, 2.75, 1.42, [[2, 0.03, 0]])
  const mirror = (points: readonly Vec2[], side: number) => points.map(([x, y]) => [x * side, y] as Vec2)
  // The spring falls behind a bow-shaped wall, runs out along it both ways
  // and comes back to the middle in front, where a keel parts the streams.
  const bow = Array.from({ length: 60 }, (_, k): Vec2 => {
    const t = -1 + 2 * k / 59
    return [t * 1.72, 4.86 - 0.42 * t * t]
  })
  const keel: Vec2[] = [[0, 4.86], rimPoint(topRim, [0, 4.55], [0, -1])]
  const vessels: VesselSpec[] = []
  const chutes = [-1, 1].map(side => {
    const at = rimPoint(topRim, [side * 0.78, 4.55], [0, -1])
    // Out of the basin, in a wide bow, onto the outer side of the spiral.
    const centre: Vec2 = [3.05, 1.05], radius = 1.08
    const swing: Vec2 = [1.75, 2.42], out = elbow([0.78, at[1] - 0.2], [0, -1], swing, 0.48)
    const lead = [...out.slice(0, -1), ...spline([out[out.length - 1], swing, [centre[0] - 0.25, centre[1] + radius + 0.02], [centre[0], centre[1] + radius]] as Vec2[])]
    const turns = Array.from({ length: 100 }, (_, k) => polar(centre, radius, Math.PI / 2 - TAU * 1.25 * (k + 1) / 100))
    const plan = [...lead, ...turns, [centre[0] + radius, centre[1] - 0.6], [centre[0] + radius, centre[1] - 1.25]] as Vec2[]
    return { at, direction: [0, -1] as Vec2, width: 0.5, crest: 0.1, path: falling(mirror(plan, side), topFloor + 0.1, 1.72) }
  })
  vessels.push(basin({
    name: 'spring-basin', floor: topFloor, wallHeight: 0.5, outline: topRim, walls: [{ points: bow }, { points: keel }],
    chutes,
  }))
  // Side basins: a volute sends each stream the long way round a quiet eye.
  const sideFloor = 1.08
  for (const side of [-1, 1]) {
    const c: Vec2 = [3.95, -1.35], rim = blob(c[0], c[1], 1.5, 1.42)
    const scroll = Array.from({ length: 70 }, (_, k) => polar(c, 1.48 - 1.24 * Math.pow(k / 69, 0.42), 2.85 + k / 69 * Math.PI * 1.45))
    // Square to the pool's rim, so that the whole lip hangs clear of it.
    const heading = -Math.PI * 0.71, direction = polar([0, 0], 1, heading)
    vessels.push(basin({
      name: side < 0 ? 'west-volute' : 'east-volute', floor: sideFloor, wallHeight: 0.46, outline: mirror(rim, side), walls: [{ points: mirror(scroll, side) }],
      spouts: [{ at: mirror([polar(c, 1.46, heading)], side)[0], direction: [direction[0] * side, direction[1]], width: 0.6, crest: 0.06, length: 0.5, device: 'wheel' }],
    }))
  }
  // The mirror pool: two arms bring the streams round to the middle.
  const poolFloor = 0.5, poolRim = blob(0, -3.85, 3.35, 1.75)
  const arms = [-1, 1].map(side => mirror(spline([rimPoint(poolRim, [0.95, -3.85], [0, 1]), [1.0, -3.3], [1.35, -4.05], [2.2, -4.45]] as Vec2[]), side))
  const front = rimPoint(poolRim, [0, -3.85], [0, -1])
  vessels.push(basin({
    name: 'mirror-pool', floor: poolFloor, wallHeight: 0.44, outline: poolRim, walls: arms.map(points => ({ points })),
    islands: [circle(0, -3.45, 0.5, 72)],
    spouts: [{ at: front, direction: [0, -1], width: 1.1, crest: 0.08, length: 0.42 }],
  }))
  const pond = nestled(blob(0, front[1] - 1.25, 1.75, 1.0, [[2, 0.03, 0]]), poolRim)
  vessels.push(lotusPond(pond, [0, front[1] - 1.5], 0.34))
  return turned({
    id: 'split', vessels,
    source: source([0, 5.44], [0, 1.75], topFloor + 0.5 + 0.32, 0.42),
    plants: [
      { kind: 'maple', at: [0, -3.45], scale: 1.0, z: poolFloor + 0.42 },
      { kind: 'cypress', at: [-3.05, 1.05], scale: 1.25 }, { kind: 'cypress', at: [3.05, 1.05], scale: 1.25 },
      { kind: 'cypress', at: [-3.9, 4.6], scale: 1.5 }, { kind: 'cypress', at: [3.9, 4.6], scale: 1.5 },
      { kind: 'lotus', at: [-0.95, front[1] - 1.2], scale: 0.9, z: 0.18 }, { kind: 'lotus', at: [0.95, front[1] - 1.2], scale: 0.9, z: 0.18 },
      { kind: 'lantern', at: [-2.7, -6.9], scale: 1 }, { kind: 'lantern', at: [2.7, -6.9], scale: 1 },
      { kind: 'flowers', at: [-1.1, 0.4], scale: 1 }, { kind: 'flowers', at: [1.1, 0.4], scale: 1 },
      { kind: 'grass', at: [-5.6, -3.4], scale: 1 }, { kind: 'grass', at: [5.6, -3.4], scale: 1 },
      { kind: 'rosemary', at: [-4.6, -4.6], scale: 1 }, { kind: 'rosemary', at: [4.6, -4.6], scale: 1 },
    ],
    landscape: {
      hill: 0.8, patches: [{ kind: 'gravel', outline: blob(0, 0.1, 1.55, 1.15) }],
      paths: [[[-3.6, -6.2], [-2.6, -7.6], [-1.0, -8.4], [1.0, -8.4], [2.6, -7.6], [3.6, -6.2]]],
    },
  }, VIEW_TURN)
}

// ---------------------------------------------------------------------------
// 4. Ribbon

function serpentine(): GardenDesign {
  // One long meander cut into three reaches at its falls. Rows lie across
  // the view, 2 m apart, each a step lower than the one behind it.
  const bend = (x: number, y: number, side: 1 | -1): Vec2[] => [70, 35, 0, -35, -70].map(deg => {
    const angle = deg / 180 * Math.PI
    return [x + side * Math.cos(angle) * 1.1, y + Math.sin(angle) * 1.1] as Vec2
  })
  const course = spline([
    [-3.4, 5.45], [-1.7, 5.7], [0.4, 5.5], ...bend(2.75, 4.5, 1), [0.9, 3.35], [-1.0, 3.5], ...bend(-2.75, 2.3, -1), [-1.0, 1.1], [0.9, 1.25],
    ...bend(2.75, 0.1, 1), [0.9, -1.1], [-0.6, -0.95], [-2.1, -1.1],
  ] as Vec2[], false, 0.05)
  const half = 0.62, height = 0.46
  const lengths: number[] = []
  course.reduce((sum, p, k) => (lengths[k] = sum + (k ? Math.hypot(p[0] - course[k - 1][0], p[1] - course[k - 1][1]) : 0)), 0)
  const total = lengths[lengths.length - 1], index = (s: number) => lengths.findIndex(l => l >= s)
  const cuts = [0, total * 0.345, total * 0.7, total], floors = [1.98, 1.36, 0.74], gap = 0.4
  const reaches = floors.map((floor, k) => {
    const line = course.slice(index(cuts[k] + (k ? gap / 2 : 0)), index(cuts[k + 1] - (k < 2 ? gap / 2 : 0)) + 1)
    const n = line.length, end = line[n - 1], before = line[n - 3], l = Math.hypot(end[0] - before[0], end[1] - before[1])
    const steps = [[0.24, 0.5], [0.22, 0.78], [0.2, 0.76]][k].map(share => Math.round(share * n))
    return basin({
      name: `ribbon-${k + 1}`, floor, wallHeight: height, outline: streamRim(line, half),
      sills: steps.map((at, s) => ({ points: acrossStream(line, at, half), crest: 0.15 - 0.06 * s, wheel: (s + k) % 2 === 0 })),
      floors: steps.map((at, s) => ({ seed: line[Math.min(n - 4, at + 12)], offset: -0.06 * (s + 1) })),
      spouts: [{ at: end, direction: [(end[0] - before[0]) / l, (end[1] - before[1]) / l], width: 0.72, crest: 0.03, length: 0.47 + (k === 2 ? 0.07 : 0) }],
    })
  })
  // The screw stands beside the bends and lifts the brook back up the hill.
  const last = course[course.length - 1], incline = Math.PI / 6, screwLength = 4.6, hub = 0.25
  const foot: Vec2 = [last[0] - 3.3, last[1] - 0.35], run = screwLength * Math.cos(incline)
  const head: Vec2 = [foot[0], foot[1] + run], headZ = hub + screwLength * Math.sin(incline)
  // Gently over the upper bends, then faster down to the pond.
  const flight = falling(spline([
    [head[0], head[1] + 0.08], [head[0] + 0.12, head[1] + 0.55], [head[0] + 0.85, head[1] + 0.85], [-3.75, 2.9], [-3.15, 1.6], [-2.2, 0.35], [-0.5, 0.0],
    [1.4, -0.4], [2.6, -1.9], [3.0, -3.4],
  ] as Vec2[]), headZ - 0.3, 1.32, 0.45, 1.98)
  const sump = basin({
    name: 'screw-sump', floor: 0.05, wallHeight: 0.5, outline: blob(foot[0] + 0.98, last[1] - 0.1, 1.95, 1.05, [[2, 0.03, 0.3], [3, 0.03, Math.PI]]),
    lifts: [{ kind: 'screw', center: foot, direction: [0, 1], radius: 0.3, hub, width: 0.6, length: screwLength, incline, path: flight }],
  })
  const pond: Vec2 = [2.6, -4.4], pondRim = blob(pond[0], pond[1], 2.2, 1.35, [[2, 0.05, 2.4], [3, 0.05, 0.4]])
  return turned({
    id: 'serpentine', vessels: [...reaches, sump, lotusPond(pondRim, [pond[0] - 1.1, pond[1]])],
    source: source([-2.75, 5.62], [-1.5, 0.9], floors[0] + height + 0.32),
    plants: [
      { kind: 'olive', at: [4.9, 5.6], scale: 1.6 }, { kind: 'maple', at: [-0.9, 2.25], scale: 0.85 }, { kind: 'pine', at: [5.4, 1.6], scale: 1.1 },
      { kind: 'lotus', at: [3.5, -4.1], scale: 1, z: 0.18 }, { kind: 'lotus', at: [2.4, -5.1], scale: 0.8, z: 0.18 },
      { kind: 'lantern', at: [-0.6, -3.4], scale: 1 }, { kind: 'grass', at: [-1.6, -3.7], scale: 1 }, { kind: 'grass', at: [5.2, -2.4], scale: 1.1 },
      { kind: 'flowers', at: [-2.6, -4.2], scale: 1 }, { kind: 'flowers', at: [1.75, 4.45], scale: 0.9 }, { kind: 'stones', at: [-0.2, -5.2], scale: 1 },
      { kind: 'rosemary', at: [-6.2, 2.6], scale: 1.1 }, { kind: 'fern', at: [5.0, 3.4], scale: 1 },
    ],
    landscape: { hill: 0.6, paths: [[[-3.6, -4.6], [-2.4, -5.2], [-1.2, -4.9], [-0.3, -4.2]]] },
  }, VIEW_TURN)
}

// ---------------------------------------------------------------------------
// 5. Lotus mandala

function waterGarden(): GardenDesign {
  const o: Vec2 = [0, 0], front = -Math.PI / 2
  const third = (k: number) => front + Math.PI + k * TAU / 3
  // Tier 1: the fountain bowl. Its spring rises in the middle and leaves by
  // three lips; three short fins send it round before it can.
  const crownFloor = 2.34, crownHeight = 0.38, crown = 1.19
  const bowl = basin({
    name: 'fountain-bowl', floor: crownFloor, wallHeight: crownHeight, rimWidth: 0.28, outline: circle(...o, crown, 120), islands: [circle(...o, 0.4, 60)],
    spouts: [0, 1, 2].map(k => ({ at: polar(o, crown, third(k)), direction: polar([0, 0], 1, third(k)), width: 0.42, crest: 0.07, length: 0.17 })),
  })
  // Tier 2: a ring in two lanes. Each stream lands in the inner lane, runs
  // to a gate half-way to the next one and doubles back along the outer.
  const ringFloor = 1.66, inner = 1.34, lane = 1.97, ringRim = 2.64
  const ring = basin({
    name: 'ring-gallery', floor: ringFloor, wallHeight: 0.46, outline: circle(...o, ringRim, 200), islands: [circle(...o, inner, 120)],
    walls: [
      ...[0, 1, 2].map((k): Polyline => ({ points: arc(...o, lane, third(k) - TAU / 6 + 0.17, third(k) + TAU / 6 - 0.17) })),
      ...[0, 1, 2].map((k): Polyline => ({ points: [polar(o, inner, third(k) + TAU / 6 + 0.17 + 0.1), polar(o, lane, third(k) + TAU / 6 + 0.17 + 0.1)] })),
    ],
    sills: [0, 1, 2].map(k => ({ points: arc(...o, lane, third(k) + TAU / 6 - 0.19, third(k) + TAU / 6 + 0.19), crest: 0.15 })),
    floors: [{ seed: polar(o, (lane + ringRim) / 2, third(0)), offset: -0.12 }],
    spouts: [0, 1, 2].map(k => ({ at: polar(o, ringRim, third(k)), direction: polar([0, 0], 1, third(k)), width: 0.46, crest: 0.03, length: 0.36, device: 'tipper' as const })),
  })
  // Tier 3: the moat. The tubes knock in turn into the inner lane; the
  // water leaves it at the back and comes round both sides to the front.
  const moatFloor = 0.64, island = 2.81, moatLane = 4.2, petals = 12, petalFoot = 4.8
  const moatRim: Ring = Array.from({ length: 480 }, (_, i) => {
    const a = i / 480 * TAU, lobe = Math.abs(Math.sin((a - front) * petals / 2 + Math.PI / 2))
    return polar(o, petalFoot + 0.33 * Math.pow(lobe, 0.75), a)
  })
  const gates = [front + Math.PI - 0.62, front + Math.PI + 0.62]
  // Half-way round each side the petals step down once more.
  const steps = [front - 1.18, front + 1.18].map((a): SillSpec => {
    const inner = polar(o, moatLane, a)
    return { points: [inner, rimPoint(moatRim, inner, polar([0, 0], 1, a))], crest: 0.06 }
  })
  const moat = basin({
    name: 'petal-moat', floor: moatFloor, wallHeight: 0.46, outline: moatRim, islands: [circle(...o, island, 200)],
    walls: [
      { points: arc(...o, moatLane, gates[1] + 0.065, gates[0] + TAU - 0.065) },
      { points: arc(...o, moatLane, gates[0] + 0.065, gates[1] - 0.065) },
    ],
    sills: [...gates.map(g => ({ points: arc(...o, moatLane, g - 0.075, g + 0.075), crest: 0.15, wheel: true })), ...steps],
    floors: [{ seed: polar(o, 4.6, front + Math.PI), offset: -0.06 }, { seed: polar(o, 4.6, front), offset: -0.13 }],
    spouts: [{ at: polar(o, petalFoot + 0.33, front), direction: [0, -1], width: 1.1, crest: 0.02, length: 0.42 }],
  })
  const pondY = -petalFoot - 0.33 - 1.27
  const column: Vec2 = o
  return turned({
    id: 'garden',
    vessels: [bowl, ring, moat, lotusPond(nestled(blob(0, pondY, 1.8, 1.0, [[2, 0.03, 0]]), moatRim), [0, pondY - 0.2], 0.38)],
    source: { tower: column, lip: polar(o, 0.8 - SOURCE_THROW, front), lipZ: crownFloor + crownHeight + 0.24, width: 0.54, round: true },
    plants: [
      { kind: 'lotus', at: polar(o, 4.62, front + 0.7), scale: 0.8, z: moatFloor + 0.14 }, { kind: 'lotus', at: polar(o, 4.62, front - 0.7), scale: 0.8, z: moatFloor + 0.14 },
      { kind: 'lotus', at: polar(o, 4.62, front + 1.7), scale: 0.9, z: moatFloor + 0.14 }, { kind: 'lotus', at: polar(o, 4.62, front - 1.7), scale: 0.9, z: moatFloor + 0.14 },
      { kind: 'lotus', at: [-0.9, pondY], scale: 0.9, z: 0.18 }, { kind: 'lotus', at: [0.95, pondY - 0.15], scale: 0.8, z: 0.18 },
      { kind: 'maple', at: polar(o, 6.7, front + 2.45), scale: 1.3 }, { kind: 'pine', at: polar(o, 6.8, front - 2.3), scale: 1.3 },
      { kind: 'cypress', at: polar(o, 6.6, front + 3.45), scale: 1.2 }, { kind: 'cypress', at: polar(o, 6.6, front + 2.85), scale: 1.0 },
      { kind: 'lantern', at: [-2.7, pondY + 0.3], scale: 1 }, { kind: 'lantern', at: [2.7, pondY + 0.3], scale: 1 },
      { kind: 'grass', at: polar(o, 6.5, front + 1.2), scale: 1 }, { kind: 'grass', at: polar(o, 6.5, front - 1.2), scale: 1 },
      { kind: 'flowers', at: polar(o, 6.4, front + 0.75), scale: 1 }, { kind: 'flowers', at: polar(o, 6.4, front - 0.75), scale: 1 },
    ],
    landscape: { paths: [arc(...o, 6.5, front + 0.55, front + 1.9, 0.6), arc(...o, 6.5, front - 0.55, front - 1.9, 0.6)] },
  }, VIEW_TURN)
}

// ---------------------------------------------------------------------------
// 6. Water dominoes

function domino(): GardenDesign {
  // Laid out from the pond up: every machine needs the height of the one it feeds.
  const courtFloor = 0.98, courtHeight = 0.56, courtTop = courtFloor + courtHeight, terrace = 0.2
  const stage: Vec2 = [0, 0.8]
  // Two flights of pails open from the seesaw like arms round the pond. Each
  // pail stands a stride further out and a step down, turned a little more.
  const steps = 4, stride = 0.46, drop = 0.4, turn = 0.26, low = courtFloor + terrace + 0.32
  const flight = (side: number) => {
    let at: Vec2 = [side * 0.92, stage[1]]
    return Array.from({ length: steps }, (_, k) => {
      const heading = -k * turn, half = heading - turn / 2, here = at
      at = [at[0] + side * Math.cos(half) * stride, at[1] + Math.sin(half) * stride]
      return { at: here, direction: [side * Math.cos(heading), Math.sin(heading)] as Vec2 }
    })
  }
  const flights = [flight(-1), flight(1)]
  const pails = flights.flatMap(pairs => pairs.map(({ at, direction }, k): ScoopSpec => (
    { kind: 'pail', at, direction, z: low + (steps - 1 - k) * drop, size: 0.8 - k * 0.03, width: 0.75 })))
  const seesaw: ScoopSpec = { kind: 'seesaw', at: stage, z: low + (steps - 1) * drop + 0.25, direction: [1, 0], size: 0.95, width: 0.86 }
  // One crescent of water catches them all; the siphon stands in its lobe.
  const arms = flights.map(pairs => {
    const { at, direction } = pairs[steps - 1]
    return [stage, ...pairs.map(pair => pair.at), [at[0] + direction[0] * 0.72, at[1] + direction[1] * 0.72] as Vec2]
  })
  const court = regions(soften(union(strokes(arms.map(points => ({ points })), 0.72), polygon(blob(0, -0.12, 1.12, 0.98))), 0.35, 0.3))
    .reduce((a, b) => regionArea(b) > regionArea(a) ? b : a).outer
  const weirs = flights.map(([first, second]): SillSpec => {
    const middle: Vec2 = [(first.at[0] + second.at[0]) / 2, (first.at[1] + second.at[1]) / 2], [dx, dy] = second.direction
    return { points: [rimPoint(court, middle, [-dy, dx]), rimPoint(court, middle, [dy, -dx])], crest: terrace }
  })
  const bell: Vec2 = [0, -0.5], mouth: Vec2 = [0, -2.02]
  const arena = basin({
    name: 'domino-court', floor: courtFloor, wallHeight: courtHeight, outline: court, sills: weirs,
    floors: flights.map(pairs => ({ seed: pairs[steps - 1].at, offset: terrace - 0.03 })),
    siphons: [{
      at: bell, trigger: 0.12, stop: 0.04, diameter: 0.43, wheel: { radius: 0.31, width: 0.6 },
      path: [[...bell, courtFloor + 0.05], [...bell, courtTop + 0.14], [...mouth, courtTop + 0.14], [...mouth, courtFloor - 0.17]],
    }],
  })
  // The domino run: out of the sluice, along the hill and back, and home to the seesaw.
  // Its end hangs clear of the seesaw's cheeks as they rock.
  const dam: Vec2 = [1.3, 4.12], end = seesaw.z + 0.7, spill = 0.46, grade = 0.036, face = dam[0] - THIN_RIM / 2
  const plan = filleted([[face - 0.4, dam[1]], [-2.85, dam[1]], [-2.85, 3.06], [2.85, 3.06], [2.85, 2.0], [0, 2.0], [0, stage[1] + 0.48]], 0.46)
  let run = 0
  const lengths = plan.map((p, i) => i ? (run += Math.hypot(p[0] - plan[i - 1][0], p[1] - plan[i - 1][1])) : 0)
  const foot = end + run * grade, crest = foot + spill
  const flume: Vec3[] = [
    // A steep ogee: the bucket hangs clear of it.
    ...[[0, 0], [0.05, 0.02], [0.12, 0.13], [0.2, 0.29], [0.3, 0.41]].map(([out, z]): Vec3 => [face - out, dam[1], crest - z]),
    ...plan.map((p, i): Vec3 => [p[0], p[1], foot - lengths[i] * grade]),
  ]
  const reservoir = basin({
    name: 'sluice-reservoir', floor: crest - 0.05, wallHeight: 0.6, outline: blob(dam[0] + 1.18, dam[1] + 0.12, 1.2, 0.86, [[2, 0.02, 0]]),
    chutes: [{ at: dam, direction: [-1, 0], width: 0.44, crest: 0.05, path: flume, gate: { blade: 0.25, travel: 0.13 }, tiles: { from: 0.95, to: run + 0.35, gap: 0.27 } }],
  })
  const pond = blob(0, -2.95, 2.3, 1.36, [[2, 0.03, 0]])
  return turned({
    id: 'domino', vessels: [reservoir, arena, lotusPond(pond, [0, -3.7])], scoops: [...pails, seesaw],
    source: { ...source([dam[0] + 1.35, dam[1] + 0.2], [1.15, 1.0], crest + 0.55 + 0.32, 0.42), flow: 0.65 },
    plants: [
      { kind: 'pine', at: [-4.1, 4.9], scale: 1.25 }, { kind: 'maple', at: [4.6, 1.5], scale: 1.05 }, { kind: 'olive', at: [-4.4, 0.6], scale: 1.1 },
      { kind: 'lotus', at: [-1.35, -3.2], scale: 0.9, z: 0.18 }, { kind: 'lotus', at: [1.45, -2.75], scale: 0.75, z: 0.18 },
      { kind: 'lantern', at: [3.0, -1.75], scale: 0.95 }, { kind: 'grass', at: [3.6, -2.3], scale: 0.9 }, { kind: 'fern', at: [-3.3, -1.5], scale: 0.9 },
      { kind: 'flowers', at: [-3.0, -2.2], scale: 0.9 }, { kind: 'flowers', at: [4.3, 0.2], scale: 0.8 }, { kind: 'stones', at: [-3.7, -2.9], scale: 0.9 },
      { kind: 'grass', at: [-4.6, 2.4], scale: 1 }, { kind: 'fern', at: [4.6, 4.2], scale: 0.9 }, { kind: 'rosemary', at: [-0.4, 5.5], scale: 1 },
    ],
    landscape: {
      hill: 0.8,
      mounds: [{ at: [2.5, 4.6], radius: 4.4, height: 2.3 }, { at: [-2.2, 4.4], radius: 3.8, height: 1.7 }],
      paths: [[[3.9, -3.7], [3.3, -3.1], [3.3, -2.3], [3.7, -1.5], [4.0, -0.7]]],
    },
  }, VIEW_TURN)
}

const builders: Record<GardenId, () => GardenDesign> = { atelier, cascade, split, serpentine, garden: waterGarden, domino }

export const GARDEN_IDS = Object.keys(builders) as GardenId[]

export function createGardenDesign(id: GardenId): GardenDesign {
  const builder = builders[id]
  if (!builder) throw new RangeError(`Unknown water garden: ${id}`)
  return builder()
}
