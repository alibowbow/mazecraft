import { describe, expect, it } from 'vitest'
import { atRate, BANK_RATE, bubblePitch, soundRecipes } from './soundBank'

describe('garden sound bank', () => {
  const bank = new Map(soundRecipes().map(({ name, make }) => [name, make()]))

  it('makes every sound whole: finite, never clipping, different at each ear', () => {
    for (const [name, [left, right]] of bank) {
      let peak = 0, apart = 0
      for (let i = 0; i < left.length; i++) { peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i])); apart = Math.max(apart, Math.abs(left[i] - right[i])) }
      expect(Number.isFinite(peak), name).toBe(true)
      expect(peak, name).toBeGreaterThan(0.1)
      expect(peak, name).toBeLessThan(name === 'space' ? 1.5 : 1.2)
      if (!name.startsWith('drop')) expect(apart, name).toBeGreaterThan(0.01)
    }
  })

  it('loops running water without a seam', () => {
    for (const name of ['brook', 'fall', 'gurgle'] as const) for (const side of bank.get(name)!) {
      let step = 0
      for (let i = 1; i < side.length; i++) step = Math.max(step, Math.abs(side[i] - side[i - 1]))
      expect(Math.abs(side[0] - side[side.length - 1]), name).toBeLessThan(step)
    }
  })

  it('lets struck things die away before they end', () => {
    for (const [name, [left]] of bank) if (/\d$/.test(name)) expect(Math.abs(left[left.length - 1]), name).toBeLessThan(0.02)
  })

  it('rings small bubbles higher, and keeps the length of a sound at another rate', () => {
    expect(bubblePitch(0.001)).toBeGreaterThan(bubblePitch(0.004) * 3.9)
    const second = new Float32Array(BANK_RATE).fill(0.5), other = atRate(second, 48000)
    expect(other.length).toBe(48000)
    expect(other.every(value => value === 0.5)).toBe(true)
  })
})
