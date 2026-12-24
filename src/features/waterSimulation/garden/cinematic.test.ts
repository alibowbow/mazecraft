import { describe, expect, it } from 'vitest'
import { frontCell, type FrontCells } from './cinematic'

describe('head of a spreading front', () => {
  // A ring of radius 4, wetted both ways round from its east end: the cells of
  // the two arms take turns, two and two, as they do on a real grid.
  const cells: { key: number; x: number; y: number }[] = []
  for (let i = 0; i <= 125; i++) for (const side of [-1, 1]) cells.push({ key: i * 0.1 + (side > 0 === i % 4 < 2 ? 0.05 : 0), x: 4 * Math.cos(i * 0.025), y: side * 4 * Math.sin(i * 0.025) })
  cells.sort((a, b) => a.key - b.key)
  const ring: FrontCells = { keys: Float32Array.from(cells, cell => cell.key), points: Float32Array.from(cells.flatMap(cell => [cell.x, cell.y])) }
  const jump = (a: number, b: number) => Math.hypot(ring.points[a * 2] - ring.points[b * 2], ring.points[a * 2 + 1] - ring.points[b * 2 + 1])

  it('is the newest cell where no head is known', () => {
    expect(frontCell(ring, 5.01, -1)).toBe(ring.keys.filter(key => key <= 5.01).length - 1)
    expect(frontCell(ring, 0, -1)).toBe(0)
  })

  it('stays with one arm of a ring, and up with the front', () => {
    let tip = -1, loose = 0, held = 0
    for (let front = 0.1; front < 12.4; front += 0.05) {
      const free = frontCell(ring, front, -1), next = frontCell(ring, front, tip)
      if (tip >= 0) { loose = Math.max(loose, jump(frontCell(ring, front - 0.05, -1), free)); held = Math.max(held, jump(tip, next)) }
      expect(ring.keys[next]).toBeLessThanOrEqual(front + 1e-6)
      expect(ring.keys[next]).toBeGreaterThan(front - 0.41)
      tip = next
    }
    expect(loose).toBeGreaterThan(6)
    expect(held).toBeLessThan(0.5)
  })

  it('jumps to the newest cell when nothing near it is new', () => {
    const { keys, points } = ring, gap = { keys: Float32Array.of(...keys.slice(0, 20), 9), points: Float32Array.of(...points.slice(0, 40), -4, 0) }
    expect(frontCell(gap, 9, 5)).toBe(20)
  })
})
