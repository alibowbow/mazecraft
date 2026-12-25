import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { displayOf, PostGovernor, sceneColorFor } from './post'
import { GardenShadows } from './shadows'

describe('garden post pipeline', () => {
  it('finds the scene colour that the grade shows as each page backdrop', () => {
    for (const hex of ['#e2eff2', '#fce5d5', '#f3f4f5', '#fafafa', '#20303a', '#4b7a3c']) {
      for (const exposure of [1, 1.02]) {
        const display = new THREE.Color(hex)
        const scene = sceneColorFor(display, exposure)
        const shown = displayOf([scene.r, scene.g, scene.b], exposure)
        const target = display.clone().convertLinearToSRGB()
        // Within one 8-bit step of the authored colour.
        expect(Math.abs(shown[0] - target.r)).toBeLessThan(1 / 255)
        expect(Math.abs(shown[1] - target.g)).toBeLessThan(1 / 255)
        expect(Math.abs(shown[2] - target.b)).toBeLessThan(1 / 255)
      }
    }
  })

  it('is monotonic, so the inversion is unique', () => {
    let previous = -1
    for (let value = 0; value <= 4; value += 0.01) {
      const [shown] = displayOf([value, value, value], 1)
      expect(shown).toBeGreaterThanOrEqual(previous - 1e-9)
      previous = shown
    }
  })

  it('steps down only after frames stay slow, ignoring idle gaps', () => {
    const governor = new PostGovernor()
    let now = 0, drops = 0
    for (let frame = 0; frame < 600; frame++) { now += 16; if (governor.frame(now)) drops++ }
    expect(drops).toBe(0)
    // A paused scene redraws rarely: long gaps are not slow frames.
    for (let frame = 0; frame < 50; frame++) { now += 5000; if (governor.frame(now)) drops++ }
    expect(drops).toBe(0)
    for (let frame = 0; frame < 400; frame++) { now += 60; if (governor.frame(now)) drops++ }
    expect(drops).toBeGreaterThanOrEqual(1)
    expect(drops).toBeLessThanOrEqual(3)
  })

  it('asks for less when frames miss 60 Hz, but not again when that gains nothing', () => {
    // A tablet at 34 fps gets a cheaper picture; once it keeps up it is left alone.
    const tablet = new PostGovernor()
    let now = 0, drops = 0
    for (let frame = 0; frame < 900; frame++) { now += drops ? 17 : 29; if (tablet.frame(now)) drops++ }
    expect(drops).toBe(1)
    // A screen held at 30 Hz stays there whatever is drawn.
    const held = new PostGovernor()
    now = drops = 0
    for (let frame = 0; frame < 3000; frame++) { now += 33.3; if (held.frame(now)) drops++ }
    expect(drops).toBe(1)
  })
})

describe('garden shadows', () => {
  it('let every lit material switch to the light kernel without a rebuild', () => {
    const shadows = new GardenShadows(), material = new THREE.MeshStandardMaterial()
    shadows.apply(new THREE.Mesh(new THREE.BufferGeometry(), material))
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: '', fragmentShader: '#include <shadowmap_pars_fragment>' }
    material.onBeforeCompile(shader as never, {} as THREE.WebGLRenderer)
    expect(shader.fragmentShader).toContain('if (uSunSimple) return')
    expect(shader.uniforms.uSunSimple).toBe(shadows.simple)
  })
})
