import { describe, expect, it } from 'vitest'
import { GARDEN_IDS, createGardenDesign } from './collection'
import { compileCraft, craftTemplates } from './craft'
import { criticalDepth } from './geometry'
import { compileGarden, type GardenLayout } from './layout'
import { SOURCE_FLOW } from './physics/world'
import { regionContains, type Vec2 } from './polygon'

const G = 9.81
/** How far the bead of a coping, and half the falling sheet, stand out from a wall's face (m). */
const OVERHANG = 0.04
// Depth and speed of the water over an open lip, as the falls draw it (falls.ts).
const openDepth = (q: number, width: number) => Math.min(0.13, criticalDepth(q, width))
const openSpeed = (q: number, width: number) => Math.min(2.2, Math.max(0.25, q / (width * Math.max(0.01, openDepth(q, width)))))

interface Fall { name: string; lip: Vec2; z: number; way: Vec2; width: number; pool: number; share: number; chain?: boolean }

/** Everything that pours, with its share of the supply once the garden runs: the outlets of a basin part it evenly. */
function pours(layout: GardenLayout): { falls: Fall[]; arriving: number[] } {
  const { source, pools, vessels, edges, lifts } = layout, into = (pool: number) => pools[pool].vessel
  const leaving = edges.filter(edge => edge.b >= 0 && into(edge.a) !== into(edge.b))
  const share = (edge: typeof edges[number]) => arriving[into(edge.a)] / leaving.filter(other => into(other.a) === into(edge.a)).length
  let arriving = vessels.map(() => 0)
  for (let k = 0; k <= vessels.length; k++) arriving = vessels.map(({ index }) =>
    leaving.reduce((sum, edge) => into(edge.b) === index ? sum + share(edge) : sum, into(source.pool) === index ? 1 : 0))
  const falls: Fall[] = [{ name: 'source', lip: source.lip, z: source.lipZ, way: source.direction, width: source.width, pool: source.pool, share: 1 }]
  for (const edge of leaving) {
    const name = `${edge.kind} ${edge.index}`
    if (edge.kind === 'spout') falls.push({ name, lip: edge.lipEnd!, z: edge.crest, way: edge.normal, width: edge.width, pool: edge.b, share: share(edge), chain: edge.chain })
    if (edge.kind !== 'chute' && edge.kind !== 'lift') continue
    const [[ax, ay], [x, y, z]] = edge.path!.slice(-2), l = Math.hypot(x - ax, y - ay)
    falls.push({ name, lip: [x, y], z, way: [(x - ax) / l, (y - ay) / l], width: edge.kind === 'lift' ? lifts[edge.lift!].width * 0.9 : edge.width, pool: edge.b, share: share(edge) })
  }
  return { falls, arriving }
}

const gardens = GARDEN_IDS.map(id => [id, createGardenDesign(id), 2.5] as const)
const crafted = craftTemplates().map(({ id, course }) => [`craft ${id}`, compileCraft(course).design!, 2] as const)

describe('falls', () => {
  it.each([...gardens, ...crafted])('of %s clear the rim across the whole lip and land in the water', (_, design, most) => {
    const layout = compileGarden(design), { falls, arriving } = pours(layout)
    // From the studio's opening supply up to the most it offers.
    for (const supply of [0.65, 1, most]) for (const { name, lip, z, way, width, pool, share, chain } of falls) {
      const total = SOURCE_FLOW * (design.source.flow ?? 1) * supply, q = total * share, { brim, floor, vessel } = layout.pools[pool]
      const { walls, interior } = layout.vessels[vessel]
      const open = (point: Vec2) => interior.some(region => regionContains(region, point)) && !walls.some(region => regionContains(region, point))
      // The water stands over its lowest outlet; a sump may be nearly empty.
      const outlets = layout.edges.filter(edge => edge.a === pool)
      const level = outlets.some(edge => edge.kind === 'lift' || edge.kind === 'siphon') ? floor
        : Math.min(...outlets.map(edge => edge.crest + criticalDepth(total * arriving[vessel] / outlets.length, edge.width)))
      // A rain chain hangs right in front of the lip.
      const reach = (to: number) => chain ? 0.05 : openSpeed(q, width) * Math.sqrt(2 * (z + openDepth(q, width) - to) / G)
      for (const side of [-0.5, -0.25, 0, 0.25, 0.5]) {
        const across = side * (chain ? 0.07 : width)
        const at = (out: number): Vec2 => [lip[0] + way[0] * out - way[1] * across, lip[1] + way[1] * out + way[0] * across]
        const where = `${name} at ${supply}×, ${side} across`
        expect(open(at(reach(brim) - OVERHANG)), `${where}, over the rim`).toBe(true)
        for (let k = 0; k <= 4; k++) expect(open(at(reach(brim + (level - brim) * k / 4))), `${where}, down to the water`).toBe(true)
      }
    }
  })
})
