import { describe, expect, it } from 'vitest'
import { DRY, G, OVERFALL, ShallowWaterGrid } from './shallowWater'

function channel(nx: number, ny: number, dx = 0.1) {
  const grid = new ShallowWaterGrid({ x0: 0, y0: 0, dx, nx, ny })
  for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) grid.solid[j * nx + i] = 0
  return grid
}

/** Step by the grid's own limit, `each` feeding and draining it. */
function run(grid: ShallowWaterGrid, time: number, each?: (dt: number) => void) {
  for (let t = 0; t < time - 1e-9;) {
    const dt = Math.min(1 / 120, grid.stableStep(), time - t)
    each?.(dt); grid.step(dt); t += dt
  }
}

/** Small deterministic generator for scattered beds and pours. */
function scatter(seed: number) {
  let state = seed
  return () => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; return ((state ^ (state >>> 13)) >>> 0) / 4294967296 }
}

describe('shallow-water grid', () => {
  it('keeps a lake at rest over an uneven bed (well balanced)', () => {
    const grid = channel(30, 12)
    for (let c = 0; c < grid.count; c++) {
      grid.bed[c] = 0.1 * Math.sin(c * 0.37) + 0.05 * Math.cos(c * 1.3)
      if (!grid.solid[c]) grid.h[c] = Math.max(0, 0.4 - grid.bed[c])
    }
    const before = grid.volume()
    for (let n = 0; n < 600; n++) grid.step(1 / 120)
    let speed = 0
    for (const value of grid.u) speed = Math.max(speed, Math.abs(value))
    for (const value of grid.v) speed = Math.max(speed, Math.abs(value))
    expect(speed).toBeLessThan(1e-6)
    expect(Math.abs(grid.volume() - before)).toBeLessThan(1e-10)
  })

  it('conserves water exactly while a dam breaks over a dry bed with walls', () => {
    const grid = channel(40, 20)
    grid.solid[10 * 40 + 20] = 1; grid.solid[11 * 40 + 20] = 1
    for (let j = 1; j < 19; j++) for (let i = 1; i < 12; i++) grid.h[j * 40 + i] = 0.5
    const before = grid.volume()
    for (let n = 0; n < 1200; n++) grid.step(1 / 240)
    expect(Math.abs(grid.volume() - before) / before).toBeLessThan(1e-12)
    for (let c = 0; c < grid.count; c++) {
      expect(grid.h[c]).toBeGreaterThanOrEqual(0)
      if (grid.solid[c]) expect(grid.h[c]).toBe(0)
    }
    // The front has run the length of the dry channel within five seconds.
    expect(grid.h[10 * 40 + 37]).toBeGreaterThan(DRY)
  })

  it('passes the broad-crested weir discharge over a step, Q = 1.705·w·H^1.5', () => {
    // A 1 m wide flume: reservoir, a crest 0.25 m high, then a steep drop.
    const nx = 60, ny = 12, dx = 0.1
    const grid = channel(nx, ny, dx)
    const crest = 30
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      grid.bed[j * nx + i] = i < crest ? 0 : i === crest ? 0.25 : -0.5
    }
    const q = 0.03, width = (ny - 2) * dx
    const outlet = Int32Array.from({ length: ny - 2 }, (_, k) => (k + 1) * nx + nx - 2)
    let head = 0
    for (let n = 0; n < 120 * 90; n++) {
      // Constant inflow at the upstream end, free outflow at the downstream end.
      for (let j = 1; j < ny - 1; j++) grid.h[j * nx + 1] += q / 120 / (ny - 2) / (dx * dx)
      grid.step(1 / 120)
      grid.withdraw(outlet, 1e9)
    }
    // Upstream head over the crest, well back from the brink.
    let sum = 0
    for (let j = 1; j < ny - 1; j++) sum += grid.bed[j * nx + 15] + grid.h[j * nx + 15]
    head = sum / (ny - 2) - 0.25
    const expected = Math.pow(q / (OVERFALL * width), 2 / 3)
    expect(head).toBeGreaterThan(expected * 0.85)
    expect(head).toBeLessThan(expected * 1.2)
  })

  it('leaves a lake exactly at rest around dry islands on a scattered bed', () => {
    const nx = 40, ny = 32, grid = channel(nx, ny), random = scatter(5)
    for (let c = 0; c < grid.count; c++) {
      grid.bed[c] = random() * 0.55
      if (random() < 0.06) grid.solid[c] = 1
      if (!grid.solid[c]) grid.h[c] = Math.max(0, 0.4 - grid.bed[c])
    }
    const before = grid.h.slice()
    run(grid, 10)
    let speed = 0, change = 0, dry = 0
    for (let c = 0; c < grid.count; c++) {
      speed = Math.max(speed, Math.abs(grid.u[c]), Math.abs(grid.v[c]))
      change = Math.max(change, Math.abs(grid.h[c] - before[c]))
      if (!grid.solid[c] && before[c] === 0) dry++
    }
    expect(dry).toBeGreaterThan(100)
    expect(speed).toBeLessThan(1e-12)
    expect(change).toBeLessThan(1e-12)
  })

  it('follows Ritter: a dam breaking onto a dry bed', () => {
    const dx = 0.1, nx = 202, ny = 5, grid = channel(nx, ny, dx), h0 = 0.5, dam = nx / 2, time = 1.5, c0 = Math.sqrt(G * h0)
    for (let j = 1; j < ny - 1; j++) for (let i = 1; i < dam; i++) grid.h[j * nx + i] = h0
    run(grid, time)
    let error = 0, count = 0, front = 0
    for (let i = 1; i < nx - 1; i++) {
      const x = (i + 0.5 - dam) * dx, along = x / time, h = grid.h[2 * nx + i]
      const exact = along < -c0 ? h0 : along > 2 * c0 ? 0 : (2 * c0 - along) ** 2 / (9 * G)
      error += Math.abs(h - exact); count++
      if (h > 0.02) front = x
    }
    expect(error / count / h0).toBeLessThan(0.012)
    // At the dam the flow is critical: h = 4/9 h0, u = 2/3 c0.
    const at = 2 * nx + dam
    expect(grid.h[at]).toBeCloseTo(4 / 9 * h0, 2)
    expect(Math.abs(grid.velocityX(at) / (2 / 3 * c0) - 1)).toBeLessThan(0.04)
    // Bed friction holds the thin tip back; where the tongue is 2 cm deep it keeps up.
    const exactFront = (2 * c0 - Math.sqrt(9 * G * 0.02)) * time
    expect(front / exactFront).toBeGreaterThan(0.85)
    expect(front / exactFront).toBeLessThan(1.03)
  })

  it('follows Stoker: a dam breaking onto shallow water sends a bore ahead', () => {
    const dx = 0.1, nx = 202, ny = 5, grid = channel(nx, ny, dx), h0 = 0.5, h1 = 0.05, dam = nx / 2, time = 1.5, c0 = Math.sqrt(G * h0)
    for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) grid.h[j * nx + i] = i < dam ? h0 : h1
    // The plateau joins the rarefaction (u + 2c = 2c0) to the bore's jump conditions.
    let low = h1, high = h0
    for (let k = 0; k < 60; k++) {
      const h = (low + high) / 2
      if (2 * (c0 - Math.sqrt(G * h)) > (h - h1) * Math.sqrt(G / 2 * (1 / h + 1 / h1))) low = h; else high = h
    }
    const speed = 2 * (c0 - Math.sqrt(G * low)), bore = speed * low / (low - h1)
    run(grid, time)
    let front = 0
    for (let i = 1; i < nx - 1; i++) if (grid.h[2 * nx + i] > (low + h1) / 2) front = (i + 1 - dam) * dx
    const plateau = 2 * nx + Math.floor(bore * time * 0.75 / dx) + dam
    expect(Math.abs(grid.h[plateau] / low - 1)).toBeLessThan(0.03)
    expect(Math.abs(grid.velocityX(plateau) / speed - 1)).toBeLessThan(0.04)
    expect(Math.abs(front - bore * time)).toBeLessThan(0.15)
  })

  it('jumps from fast to slow flow at the Belanger depth ratio', () => {
    // Fast flow enters at Froude 3 and meets the pool behind a tail weir.
    const dx = 0.1, nx = 122, ny = 5, grid = channel(nx, ny, dx)
    const h1 = 0.06, u1 = 3 * Math.sqrt(G * h1), q = h1 * u1
    for (let c = 0; c < grid.count; c++) grid.bed[c] = c % nx > nx - 3 ? -1 : 0
    const outlet = Int32Array.from({ length: ny - 2 }, (_, k) => (k + 1) * nx + nx - 2)
    for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 3; i++) grid.h[j * nx + i] = i < 60 ? h1 : 0.19
    run(grid, 60, () => {
      for (let j = 1; j < ny - 1; j++) for (let i = 1; i < 4; i++) { const c = j * nx + i; grid.h[c] = h1; grid.u[c + 1] = u1; grid.qx[c + 1] = q }
      grid.withdraw(outlet, 1e9)
    })
    // The jump stands where the depth first passes critical.
    const critical = Math.cbrt(q * q / G), row = 2 * nx
    let jump = 1
    while (jump < nx && grid.h[row + jump] < critical) jump++
    expect(jump).toBeGreaterThan(12)
    expect(jump).toBeLessThan(100)
    const before = grid.h[row + jump - 2], after = grid.h[row + jump + 6], froude = q / before / Math.sqrt(G * before)
    const belanger = (Math.sqrt(1 + 8 * froude * froude) - 1) / 2
    expect(froude).toBeGreaterThan(1.8)
    expect(Math.abs(after / before / belanger - 1)).toBeLessThan(0.04)
  })

  it('spreads a round column evenly: a quarter turn changes nothing', () => {
    const n = 62, dx = 0.1, grid = channel(n, n, dx), middle = (n - 1) / 2
    for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) {
      grid.h[j * n + i] = Math.hypot(i - middle, j - middle) < 8 ? 0.5 : 0.04
    }
    run(grid, 0.8)
    let turned = 0, straight = 0, slanted = 0
    for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) {
      turned = Math.max(turned, Math.abs(grid.h[j * n + i] - grid.h[i * n + (n - 1 - j)]))
      const x = Math.abs(i - middle), y = Math.abs(j - middle), r = Math.hypot(x, y) * dx
      if (grid.h[j * n + i] < 0.06) continue
      if (y < 1) straight = Math.max(straight, r)
      if (x === y) slanted = Math.max(slanted, r)
    }
    expect(turned).toBeLessThan(1e-9)
    // The ring has left the column well behind, as far along the diagonal as along the axes.
    expect(straight).toBeGreaterThan(1.8)
    expect(straight).toBeLessThan(2.9)
    expect(Math.abs(straight - slanted)).toBeLessThan(0.16)
  })

  it('carries a jet on across a still basin, its momentum intact', () => {
    // A channel 0.4 m wide lets 48 l/s into 6 x 4 m of water 0.2 m deep, which spills over the far end.
    const dx = 0.1, nx = 72, ny = 42, grid = channel(nx, ny, dx), depth = 0.2, speed = 0.6
    for (let c = 0; c < grid.count; c++) {
      const i = c % nx, j = Math.floor(c / nx)
      if (i <= 10 && (j < 19 || j > 22)) grid.solid[c] = 1
      if (i >= nx - 3) grid.bed[c] = i === nx - 3 ? 0.163 : -0.5; else if (!grid.solid[c]) grid.h[c] = depth
    }
    const outlet = Int32Array.from({ length: ny - 2 }, (_, k) => (k + 1) * nx + nx - 2)
    const feed = (dt: number) => {
      for (let j = 19; j <= 22; j++) grid.h[j * nx + 1] += speed * depth * dt / dx
      grid.withdraw(outlet, 1e9)
    }
    run(grid, 5, feed)
    const sections = [13, 22, 32, 42], momentum = [0, 0, 0, 0], fastest = [0, 0, 0, 0]
    let steps = 0
    run(grid, 30, dt => {
      feed(dt); steps++
      sections.forEach((i, k) => {
        let top = 0
        for (let j = 1; j < ny - 1; j++) {
          const c = j * nx + i, u = grid.velocityX(c), h = grid.h[c]
          momentum[k] += (h * u * u + G / 2 * (h * h - depth * depth)) * dx; top = Math.max(top, u)
        }
        fastest[k] += top
      })
    })
    // Flux of momentum and pressure through every section is what the channel brings in, less bed friction.
    for (const sum of momentum) expect(Math.abs(sum / steps / (speed * speed * depth * 0.4) - 1)).toBeLessThan(0.08)
    // Water that only fell down its own slope would fan out to a tenth of this.
    for (const sum of fastest) expect(sum / steps).toBeGreaterThan(speed * 0.7)
  })

  it('loses no water in a long run of pours, walls, steps and drains', () => {
    const nx = 36, ny = 28, grid = channel(nx, ny), random = scatter(11)
    for (let c = 0; c < grid.count; c++) {
      grid.bed[c] = Math.floor(random() * 4) * 0.12
      if (random() < 0.12) grid.solid[c] = 1
      else if (!grid.solid[c]) grid.h[c] = random() * 0.2
    }
    let held = grid.volume(), fastest = 0
    for (let n = 0; n < 120 * 60; n++) {
      if (n % 40 < 25) {
        const volume = 4e-4 * random()
        held += volume - grid.deposit(0.3 + random() * 3, 0.3 + random() * 2.2, volume, random() * 4 - 2, random() * 4 - 2, 0.14, random() * 0.6, 0.6, 0.8)
      }
      if (n % 7 === 0) held -= grid.withdraw(Int32Array.of(5 * nx + 5, 5 * nx + 6, 20 * nx + 30), random() * 2e-3)
      grid.step(1 / 120)
      fastest = Math.max(fastest, grid.speed)
    }
    expect(Math.abs(grid.volume() - held) / held).toBeLessThan(1e-11)
    expect(fastest).toBeLessThan(6)
    for (let c = 0; c < grid.count; c++) expect(grid.h[c]).toBeGreaterThanOrEqual(0)
  })

  it('takes a heavy pour without a spike or a hole, on a pool and on dry ground', () => {
    for (const depth of [0.12, 0]) {
      const nx = 42, ny = 42, dx = 0.1, grid = channel(nx, ny, dx)
      for (let c = 0; c < grid.count; c++) if (!grid.solid[c]) grid.h[c] = depth
      const highest = [0, 0], step = 1 / 120
      let lowest = Infinity, ripple = 0
      for (let n = 0; n < 120 * 6; n++) {
        // Forty litres a second off a spout half a metre wide, moving forward at 1.5 m/s.
        grid.deposit(1.53, 2.07, 0.04 * step, 1.5, 0, 0.14, 0.5, 0, 1)
        grid.step(step)
        if (n < 120) continue
        for (let j = 2; j < ny - 2; j++) for (let i = 2; i < nx - 2; i++) {
          const c = j * nx + i, mean = (grid.h[c - 1] + grid.h[c + 1] + grid.h[c - nx] + grid.h[c + nx]) / 4
          highest[0] = Math.max(highest[0], grid.h[c]); lowest = Math.min(lowest, grid.h[c]); ripple = Math.max(ripple, Math.abs(grid.h[c] - mean))
        }
        highest[1] = Math.max(highest[1], grid.volume() / (40 * 40 * dx * dx))
      }
      expect(highest[0]).toBeLessThan(highest[1] + 0.09)
      expect(ripple).toBeLessThan(0.03)
      if (depth) expect(lowest).toBeGreaterThan(depth * 0.5)
      // No odd-even pattern in the current that ripples are carried by.
      let odd = 0, all = 0
      for (let j = 2; j < ny - 2; j++) for (let i = 2; i < nx - 2; i++) {
        const c = j * nx + i, u = grid.velocityX(c), alternating = u - (grid.velocityX(c - 1) + grid.velocityX(c + 1) + grid.velocityX(c - nx) + grid.velocityX(c + nx)) / 4
        odd += alternating * alternating; all += u * u
      }
      expect(Math.sqrt(odd / all)).toBeLessThan(0.25)
    }
  })
})
