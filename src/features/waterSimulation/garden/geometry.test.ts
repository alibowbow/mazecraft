import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { compileCraft, craftTemplates } from './craft'
import { createGardenDesign, GARDEN_IDS } from './collection'
import { buildGardenSolids, PLINTH_RADIUS } from './geometry'
import { gardenTerrain } from './landscape'
import { compileGarden, type GardenLayout } from './layout'
import type { Vec2 } from './polygon'
import { waterLips } from './surfaceMesh'

const layouts: [string, () => GardenLayout][] = [
  ...GARDEN_IDS.map(id => [id, () => compileGarden(createGardenDesign(id))] as [string, () => GardenLayout]),
  ...craftTemplates().map(template => [`craft ${template.id}`, () => compileGarden(compileCraft(template.course).design!)] as [string, () => GardenLayout]),
]

const area = (ring: readonly Vec2[]) => ring.reduce((sum, [x, y], i) => { const [u, v] = ring[(i + 1) % ring.length]; return sum + x * v - u * y }, 0) / 2

/** Everything ceramic but the walls, ready to be measured with rays. */
function trimOf(layout: GardenLayout): { hit: (from: THREE.Vector3, way: THREE.Vector3) => number; dispose: () => void } {
  const { height } = gardenTerrain(layout), solids = buildGardenSolids(layout, (x, y) => height(x, y))
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), mesh = new THREE.Mesh(solids.trim, material), ray = new THREE.Raycaster()
  return {
    hit: (from, way) => { ray.set(from, way.clone().normalize()); return ray.intersectObject(mesh)[0]?.distance ?? Infinity },
    dispose: () => { material.dispose(); for (const geometry of Object.values(solids)) geometry?.dispose() },
  }
}

describe('garden ceramics', () => {
  it.each(layouts)('casts the walls of %s without spikes or slivers', (_, compile) => {
    for (const vessel of compile().vessels) for (const region of vessel.walls) {
      expect(Math.abs(area(region.outer)), vessel.spec.name).toBeGreaterThan(0.02)
      for (const ring of [region.outer, ...region.holes]) ring.forEach(([x, y], i) => {
        const [ax, ay] = ring[(i + ring.length - 1) % ring.length], [bx, by] = ring[(i + 1) % ring.length]
        const turn = Math.atan2((x - ax) * (by - y) - (y - ay) * (bx - x), (x - ax) * (bx - x) + (y - ay) * (by - y))
        // Every corner is rounded: a wall never doubles back on itself in one point.
        expect(Math.abs(turn) * 180 / Math.PI, `${vessel.spec.name} at ${x.toFixed(3)}, ${y.toFixed(3)}`).toBeLessThan(60)
      })
    }
  })

  it.each(layouts)('stands the source of %s on the ground all round', (_, compile) => {
    const layout = compile(), { height } = gardenTerrain(layout), [tx, ty] = layout.source.tower, trim = trimOf(layout)
    for (let k = 0; k < 24; k++) {
      const a = (k + 0.3) / 12 * Math.PI, out = new THREE.Vector3(Math.cos(a), Math.sin(a), 0)
      const ground = height(tx + out.x * PLINTH_RADIUS, ty + out.y * PLINTH_RADIUS)
      // The lawn leaves a hole of just under this radius: the plinth fills it, from below the grass to above it.
      for (const above of [-0.05, 0.02]) {
        const reach = 0.6 - trim.hit(new THREE.Vector3(tx + out.x * 0.6, ty + out.y * 0.6, ground + above), out.clone().negate())
        expect(reach, `${(a * 180 / Math.PI).toFixed(0)}°, ${above} m off the ground`).toBeGreaterThan(0.34)
      }
    }
    trim.dispose()
  })

  it.each(layouts)('holds the water of %s between its cheeks right to the lip', (_, compile) => {
    const layout = compile(), trim = trimOf(layout)
    for (const { edge, start, direction: [dx, dy], length, width, crest } of waterLips(layout)) {
      if (edge >= 0 && layout.edges[edge].kind !== 'spout') continue
      for (const before of [0.002, 0.05, 0.1]) for (const side of [-1, 1]) for (const depth of [0.05, 0.1]) {
        const x = start[0] + dx * (length - before), y = start[1] + dy * (length - before)
        const clear = trim.hit(new THREE.Vector3(x, y, crest + depth), new THREE.Vector3(-dy * side, dx * side, 0))
        // No more than the fall itself is wide, so that no strip of water ends in the air beside it.
        expect(clear, `edge ${edge}, ${before} m before the lip`).toBeGreaterThan(width * 0.49)
        expect(clear, `edge ${edge}, ${before} m before the lip`).toBeLessThan(width / 2 + 0.004)
      }
    }
    trim.dispose()
  })
})
