import * as THREE from 'three'
import { SurfaceTrackball } from '../freeSurface/camera3d'
import type { BasinSnapshot } from '../freeSurface/basinSimulation'
import type { WaterAppearance } from '../freeSurface/appearance'
import { DEFAULT_WATER_LOOK, normalizeWaterLook, type WaterLight, type WaterLook, type WaterTheme } from '../freeSurface/lookdev'
import type { GardenKey } from './index'
import { gardenLayout, type GardenLayout } from './layout'
import { FAR, gardenField } from './flowField'
import { buildGardenSolids } from './geometry'
import { sceneColorFor, type PostTier } from './post'
import { CinematicDirector, frontCell, type FrontCells } from './cinematic'
import { GardenFloaters } from './floaters3d'
import type { Listener } from './sound'
import { createAgedMaterial, createStoneMaterial, createGardenUniforms, createStoneUniforms, createWallDepthMaterial, createWaterMaterial, writeHeight, type GardenUniforms } from './materials'
import { shoreField } from './shore'
import { buildBedSurface, buildWaterSurface } from './surfaceMesh'
import { GardenShadows } from './shadows'
import { createVesselWaterMaterial } from './fallingWater'
import { GardenFalls } from './falls'
import { GardenLotus, GardenPlants, PLANT_HEIGHT } from './plants'
import { flowerSpots, GardenLandscape, gardenTerrain, type Terrain } from './landscape'
import { chainAction, ChainDevices } from './chainDevices'
import { GardenDevices } from './devices'
import { GardenChannels } from './channels'
import { createGardenSky } from './environment'
import { PROFILE_SAMPLES, transportEdges, type GardenSnapshot } from './simulation'
import { NO_WATER, surfacePlan } from './physics/surface'
import { resample } from './geometry'

interface Finish {
  /** Body colour of walls and spouts, and of the layers that run through it. */
  stone: string; vein: string
  bed: string
  /** The line of metal above the water. */
  inlay: string
  roughness: number
  /** How strongly it shows its layers, its open pores and its crystals. */
  character: readonly [strata: number, pores: number, crystals: number]
}

/** One stone per collection colour: honed, matt, each with one metal. */
export const GARDEN_STONES: Record<WaterTheme, Finish> = {
  // White marble, warm in its veins.
  porcelain: { stone: '#efe7d9', vein: '#d8c6a8', bed: '#efe3c8', inlay: '#d9b878', roughness: 0.52, character: [0.75, 0.2, 0.15] },
  // Mist-blue marble.
  glacier: { stone: '#dde3e2', vein: '#a3b7bd', bed: '#e2e6dc', inlay: '#d9b878', roughness: 0.5, character: [1.2, 0.1, 0.2] },
  // Rose sandstone.
  terrace: { stone: '#ead0bc', vein: '#cf9c80', bed: '#ecdcc6', inlay: '#d6a585', roughness: 0.62, character: [1.2, 0.2, 0.3] },
  // Jade.
  sage: { stone: '#d3dbc8', vein: '#98b196', bed: '#e4e6d2', inlay: '#d9b878', roughness: 0.48, character: [1.2, 0, 0.2] },
  // Slate, dark enough to set the water glowing.
  basalt: { stone: '#77797a', vein: '#4b5157', bed: '#dcdfd6', inlay: '#e2c48a', roughness: 0.5, character: [1.1, 0.1, 0.8] },
}

interface Mood {
  /** Page colour around the garden, and its ground. */
  background: string; ground: string
  /** Towards the sun (z up), its colour and strength, and how much it softens shadows per metre. */
  sun: readonly [number, number, number]; color: string; intensity: number; softness: number
  /** Strength of the sky's light, its warmth (0 cool – 1 golden) and how much cloud it holds. */
  sky: number; warmth: number; haze: number
  exposure: number
}

/** Three times of day, not three filters: each has its own sun, sky and shadow. */
const LIGHTING: Record<WaterLight, Mood> = {
  // A clear spring morning: strong warm sun from the left, open shade as blue as the sky.
  daylight: { background: '#e2eff2', ground: '#d9c3a3', sun: [-0.66, -0.34, 0.8], color: '#ffefd2', intensity: 3.5, softness: 0.05, sky: 0.95, warmth: 0.15, haze: 0.35, exposure: 1.02 },
  // The last hour: honey-coloured sun, long shadows filled by a rosy sky.
  golden: { background: '#fbe9dc', ground: '#d8bc97', sun: [-0.72, -0.5, 0.44], color: '#ffcf98', intensity: 4.3, softness: 0.045, sky: 0.85, warmth: 0.5, haze: 0.6, exposure: 1.1 },
  // A bright north window: broad neutral light, shadows that barely have an edge.
  studio: { background: '#f3f4f5', ground: '#d6cec2', sun: [-0.5, -0.24, 0.9], color: '#fffaf2', intensity: 2.4, softness: 0.15, sky: 0.9, warmth: 0.0, haze: 1.0, exposure: 1.05 },
}

/**
 * An authored water garden: honed stone labyrinth basins, pools at their
 * simulated levels, falls and spray driven by the simulated discharge, set
 * into a planted island on a studio floor, under a daylight sky.
 */
export class GardenPresentation3D {
  readonly scene = new THREE.Scene()
  /** The studio view (orthographic) and the film camera of the cinematic mode. */
  private readonly orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 120)
  private readonly film = new THREE.PerspectiveCamera(30, 1, 0.1, 400)
  private cinematic = false
  private readonly director: CinematicDirector
  get camera(): THREE.Camera { return this.cinematic ? this.film : this.orthographic }
  readonly target = new THREE.Vector3()
  readonly viewSize = new THREE.Vector2(1, 1)
  readonly viewDirection = new THREE.Vector3(0, 0, 1)
  readonly content = new THREE.Group()
  readonly toneMapping = THREE.NeutralToneMapping
  exposure = 1.0
  readonly layout: GardenLayout
  private readonly uniforms: GardenUniforms
  private readonly wallMaterial: THREE.MeshPhysicalMaterial
  private readonly bedMaterial: THREE.MeshPhysicalMaterial
  private readonly trimMaterial: THREE.MeshPhysicalMaterial
  private readonly waterMaterial: THREE.MeshPhysicalMaterial
  private readonly terrain: Terrain
  private readonly landscape: GardenLandscape
  private readonly groundBackground: THREE.IUniform<THREE.Color>
  /** Water standing in the source bowl, buckets and pots. */
  private readonly vesselWater: ReturnType<typeof createVesselWaterMaterial>
  private readonly soilMaterial = writeHeight(new THREE.MeshStandardMaterial({ color: 0x5b4632, roughness: 1 }))
  private readonly geometries: THREE.BufferGeometry[] = []
  private readonly materials: THREE.Material[] = []
  private readonly falls: GardenFalls
  private readonly plants: GardenPlants
  private readonly lotus: GardenLotus
  private readonly floaters = new GardenFloaters()
  private readonly devices: GardenDevices
  private readonly chain: ChainDevices
  private readonly channels: GardenChannels
  private shadowFrame = 0
  private shadowEvery = 3
  /** Something has moved since the shadows were last drawn. */
  private shadowStale = false
  private readonly sun = new THREE.DirectionalLight(0xfff4e2, 3)
  private readonly shadows = new GardenShadows()
  private readonly stone = createStoneUniforms()
  private readonly center: THREE.Vector3
  private readonly extent: THREE.Vector3
  /** The overview frames the whole island: its middle and size in the default view's plane. */
  private readonly overview: { center: THREE.Vector3; width: number; height: number }
  private environment: THREE.WebGLRenderTarget | null = null
  private look: WaterLook = { ...DEFAULT_WATER_LOOK }
  private lightKey = ''
  private inflow = true
  private state: GardenSnapshot['garden'] | null = null
  /** Camera that travels with the water: smoothed focus and framing height. */
  private follow = false
  private readonly focus = new THREE.Vector3()
  /** Where the tracking camera is gliding to. */
  private readonly desired = new THREE.Vector3()
  private focusHeight = 0
  private focusTime: number | null = null
  private view: { width: number; height: number; zoom: number; panX: number; panY: number; orientation: THREE.Quaternion } | null = null
  /** Per pool: its bed cells, to find the tip of a front, and the cell where it last was (-1: dry). */
  private readonly frontCells: FrontCells[]
  private readonly frontTips: Int32Array
  private readonly channelPaths: [number, number, number][][]
  /** When each pool / channel first took water, to follow the newest arrival. */
  private readonly started: Float64Array
  private disposed = false
  private postOutput = false
  private readonly surfaceData: Uint16Array
  private readonly surfaceTexture: THREE.DataTexture

  constructor(id: GardenKey, private readonly renderer: THREE.WebGLRenderer) {
    const layout = this.layout = gardenLayout(id)
    this.scene.name = `water-garden-${id}`
    const shore = shoreField(layout)
    this.uniforms = createGardenUniforms(gardenField(layout), shore)
    this.vesselWater = createVesselWaterMaterial(this.uniforms)
    const { bounds } = layout
    this.center = new THREE.Vector3((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, layout.height * 0.35)
    this.extent = new THREE.Vector3(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, layout.height)
    const plan = gardenField(layout)
    const perPool: { key: number; x: number; y: number }[][] = layout.pools.map(() => [])
    for (let i = 0; i < plan.entry.length; i++) {
      const key = plan.entry[i], owner = plan.data[i * 4 + 3] - 1
      if (owner < 0 || key >= FAR || i % 2) continue
      const cx = i % plan.width, cy = Math.floor(i / plan.width)
      perPool[owner]?.push({ key, x: plan.bounds[0] + (cx + 0.5) * plan.cell, y: plan.bounds[1] + (cy + 0.5) * plan.cell })
    }
    this.frontCells = perPool.map(list => {
      list.sort((a, b) => a.key - b.key)
      return { keys: Float32Array.from(list, cell => cell.key), points: Float32Array.from(list.flatMap(cell => [cell.x, cell.y])) }
    })
    this.frontTips = new Int32Array(layout.pools.length).fill(-1)
    this.channelPaths = transportEdges(layout).map(edge => resample(edge.path!, 0.1).map(p => [p[0], p[1], p[2]] as [number, number, number]))
    this.started = new Float64Array(layout.pools.length + this.channelPaths.length).fill(-1)
    // Devices worth a close look, for the cinematic camera's tour.
    const sights = [
      ...layout.tippers.map(t => new THREE.Vector3(t.pivot[0], t.pivot[1], t.pivotZ)),
      ...layout.wheels.map(w => new THREE.Vector3(w.center[0], w.center[1], w.z)),
      ...layout.lifts.map(l => new THREE.Vector3(l.center[0], l.center[1], l.hub)),
      ...layout.gates.map(g => new THREE.Vector3(g.at[0], g.at[1], g.crest)),
      ...layout.scoops.filter(s => s.kind === 'seesaw').map(s => new THREE.Vector3(s.at[0], s.at[1], s.z)),
      ...layout.siphons.map(p => new THREE.Vector3(p.at[0], p.at[1], p.base + p.trigger)),
      new THREE.Vector3(layout.source.landing[0], layout.source.landing[1], layout.source.lipZ),
    ]
    const facing = new THREE.Vector3(0, 0, 1).applyQuaternion(new SurfaceTrackball().orientation)
    this.director = new CinematicDirector(this.center, this.extent, Math.atan2(facing.y, facing.x), sights)

    this.wallMaterial = createStoneMaterial(this.uniforms, 'wall', this.stone)
    this.bedMaterial = createStoneMaterial(this.uniforms, 'bed', this.stone)
    this.trimMaterial = createStoneMaterial(this.uniforms, 'trim', this.stone)
    this.waterMaterial = createWaterMaterial(this.uniforms)
    this.terrain = gardenTerrain(layout)
    this.landscape = new GardenLandscape(layout, this.terrain)
    this.groundBackground = this.landscape.background
    this.overview = this.measureOverview()
    const wallDepth = createWallDepthMaterial(this.uniforms)
    this.materials.push(this.wallMaterial, this.bedMaterial, this.trimMaterial, this.waterMaterial, this.vesselWater.material, this.soilMaterial, wallDepth)

    const solids = buildGardenSolids(layout, this.terrain.height)
    const mesh = (geometry: THREE.BufferGeometry, material: THREE.Material, name: string, cast = true) => {
      const result = new THREE.Mesh(geometry, material)
      result.name = name; result.castShadow = cast; result.receiveShadow = true
      this.geometries.push(geometry)
      this.content.add(result)
      return result
    }
    const walls = mesh(solids.walls, this.wallMaterial, 'garden-stone-walls')
    walls.customDepthMaterial = wallDepth
    walls.frustumCulled = false
    // Beds follow the physics exactly: the rill slopes and step crests the
    // water actually runs over.
    solids.beds.dispose()
    const surface = surfacePlan(layout)
    mesh(buildBedSurface(layout, surface, shore), this.bedMaterial, 'garden-stone-beds', false)
    const { grid: sg } = surface
    this.surfaceData = new Uint16Array(sg.width * sg.height * 4)
    this.surfaceTexture = new THREE.DataTexture(this.surfaceData, sg.width, sg.height, THREE.RGBAFormat, THREE.HalfFloatType)
    this.surfaceTexture.minFilter = this.surfaceTexture.magFilter = THREE.NearestFilter
    this.surfaceTexture.name = 'garden-simulated-surface'
    const none = THREE.DataUtils.toHalfFloat(NO_WATER)
    for (let t = 0; t < sg.width * sg.height; t++) this.surfaceData[t * 4] = none
    this.surfaceTexture.needsUpdate = true
    this.uniforms.uSurface.value.dispose()
    this.uniforms.uSurface.value = this.surfaceTexture
    this.uniforms.uSurfaceBounds.value.set(sg.x0, sg.y0, sg.cell)
    // Which vessel simulates each texel (+1), to keep beds and water in their own.
    const owner = new THREE.DataTexture(Uint8Array.from(surface.texelVessel, v => v + 1), sg.width, sg.height, THREE.RedFormat, THREE.UnsignedByteType)
    owner.minFilter = owner.magFilter = THREE.NearestFilter
    owner.needsUpdate = true
    this.uniforms.uOwner.value.dispose()
    this.uniforms.uOwner.value = owner
    mesh(solids.trim, this.trimMaterial, 'garden-spouts-and-tower')
    if (solids.planterSoil) mesh(solids.planterSoil, this.soilMaterial, 'garden-planter-soil', false)
    const brass = createAgedMaterial('#ecdcb4', '#d9c08c', { metalness: 1, roughness: 0.34 })
    const opening = writeHeight(new THREE.MeshBasicMaterial({ color: 0x0b1416, side: THREE.DoubleSide }))
    this.materials.push(brass, opening)
    mesh(solids.brass, brass, 'garden-brass-pipe-and-drains')
    mesh(solids.openings, opening, 'garden-pipe-bore-and-drain-holes', false)
    mesh(solids.bowl, this.vesselWater.material, 'garden-source-bowl-water', false)
    // The water sheet shares the bed's height field and rides above it.
    const water = mesh(buildWaterSurface(layout, surface, shore), this.waterMaterial, 'garden-pool-water', false)
    water.frustumCulled = false
    water.renderOrder = 2

    this.scene.add(this.landscape.group)

    this.devices = new GardenDevices(layout, this.trimMaterial, brass, this.vesselWater.material)
    this.content.add(this.devices.group)
    this.chain = new ChainDevices(layout, this.trimMaterial, brass, this.vesselWater.material)
    this.content.add(this.chain.group)
    this.channels = new GardenChannels(layout, this.uniforms)
    this.content.add(this.channels.mesh)
    this.falls = new GardenFalls(layout, this.uniforms)
    this.content.add(this.falls.group)
    this.lotus = new GardenLotus(layout, surface)
    this.content.add(this.lotus.group)
    this.plants = new GardenPlants()
    layout.design.plants.forEach((plant, i) => {
      if (plant.kind === 'lotus') return
      // Planting keeps clear of every basin and channel and stands on the
      // terrain; an authored height (on an island) is exact.
      const [x, y] = plant.z === undefined ? this.terrain.settle(plant.at, 0.12 + 0.24 * plant.scale) : plant.at
      this.plants.add(plant.kind, x, y, plant.z ?? this.terrain.height(x, y), plant.scale, 17 + i * 31, plant.z === undefined ? this.terrain.height : undefined)
    })
    flowerSpots(layout, this.terrain).forEach(({ at: [x, y], scale }, i) => this.plants.add('flowers', x, y, this.terrain.height(x, y), scale, 7001 + i * 13, this.terrain.height))
    for (const vessel of layout.vessels) vessel.spec.planters.forEach((at, i) => this.plants.add('rosemary', at[0], at[1], vessel.top - 0.04, 0.55, 5 + i * 13))
    this.plants.build()
    this.content.add(this.plants.group)
    this.content.add(this.floaters.group)
    this.scene.add(this.content)

    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(2048, 2048)
    this.sun.shadow.bias = -0.00025
    this.sun.shadow.normalBias = 0.03
    this.sun.shadow.autoUpdate = false
    this.scene.add(this.sun, this.sun.target)
    this.shadows.apply(this.scene)
    this.setLook(this.look)
    this.updateView(1, 1, 1, 0, 0, new SurfaceTrackball().orientation)
  }

  addFunnel(_group: THREE.Group): void {}

  /**
   * Compile every shader up front, in parallel where the driver allows, so
   * the first frame and the first falls never stall the page. Hidden parts
   * (falls, spray, bucket water) are shown just long enough to be compiled.
   */
  async warmUp(target: THREE.WebGLRenderTarget | null = null): Promise<void> {
    const renderer = this.renderer
    const hidden: THREE.Object3D[] = []
    this.scene.traverse(object => { if (!object.visible) { hidden.push(object); object.visible = true } })
    const shadows = renderer.shadowMap.enabled, toneMapping = renderer.toneMapping, previous = renderer.getRenderTarget()
    renderer.shadowMap.enabled = true
    renderer.toneMapping = this.toneMapping
    // Programs depend on where they draw (HDR target or screen).
    renderer.setRenderTarget(target)
    let pending: Promise<unknown>
    try { pending = renderer.compileAsync(this.scene, this.camera) } finally {
      renderer.setRenderTarget(previous)
      renderer.shadowMap.enabled = shadows
      renderer.toneMapping = toneMapping
      for (const object of hidden) object.visible = false
    }
    await pending
  }

  setLook(next: Partial<WaterLook>): void {
    if (this.disposed) return
    this.look = normalizeWaterLook(next, this.look)
    const finish = GARDEN_STONES[this.look.theme] ?? GARDEN_STONES.porcelain, body = new THREE.Color(finish.stone), vein = new THREE.Color(finish.vein)
    for (const material of [this.wallMaterial, this.trimMaterial]) { material.color.set(this.look.wallColor ?? finish.stone); material.roughness = finish.roughness }
    this.stone.uVein.value.setRGB(vein.r / body.r, vein.g / body.g, vein.b / body.b)
    this.stone.uInlay.value.set(finish.inlay)
    this.stone.uStone.value.set(...finish.character)
    this.bedMaterial.color.set(finish.bed)
    this.bedMaterial.roughness = Math.min(0.75, finish.roughness + 0.05)
    this.uniforms.uWallScale.value = 1 + Math.max(0, this.look.wallHeight - 1) * 0.8
    const mood = LIGHTING[this.look.light]
    const direction = new THREE.Vector3(...mood.sun).normalize()
    this.sun.color.set(mood.color)
    this.sun.intensity = mood.intensity
    this.sun.position.copy(this.center).addScaledVector(direction, 30)
    this.sun.target.position.copy(this.center)
    this.sun.target.updateMatrixWorld()
    this.uniforms.uSunDirection.value.copy(direction)
    this.exposure = mood.exposure
    this.falls.setLight(new THREE.Color(mood.color).lerp(new THREE.Color(0xffffff), 0.5).multiplyScalar(0.95))
    this.applyBackdrop()
    this.scene.environmentIntensity = mood.sky
    const key = this.look.light
    if (key !== this.lightKey) {
      this.lightKey = key
      this.environment?.dispose()
      this.environment = createGardenSky(this.renderer, { sun: [direction.x, direction.y, direction.z], sunColor: new THREE.Color(mood.color), warmth: mood.warmth, haze: mood.haze })
      this.scene.environment = this.environment.texture
    }
    this.fitShadow()
    this.shadows.update(this.sun, mood.softness)
    this.sun.shadow.needsUpdate = true
    this.renderer.shadowMap.needsUpdate = true
  }

  /**
   * The scene is either tone mapped straight to the screen or rendered in
   * HDR for the post pipeline (post.ts). Either way the backdrop, and the
   * ground where it fades into it, must come out as the mood's page colour.
   */
  setPostOutput(enabled: boolean): void {
    if (this.postOutput === enabled) return
    this.postOutput = enabled
    this.applyBackdrop()
  }

  /**
   * Slower devices get smaller shadow kernels (tier 1 and below a single
   * fixed one), see the beds through the water in a smaller picture and
   * redraw moving shadows less often: together most of what a frame costs.
   */
  setTier(tier: PostTier): void {
    this.shadows.setDetail(tier <= 1 ? 'light' : tier === 2 ? 'medium' : 'fine')
    this.renderer.transmissionResolutionScale = tier <= 1 ? 0.5 : tier === 2 ? 0.7 : 1
    this.shadowEvery = tier === 3 ? 3 : 4
  }

  private applyBackdrop(): void {
    const display = new THREE.Color(LIGHTING[this.look.light].background)
    if (this.postOutput) {
      const scene = sceneColorFor(display, this.exposure)
      this.groundBackground.value.copy(scene)
      this.scene.background = scene
    } else {
      this.groundBackground.value.copy(display).convertLinearToSRGB()
      this.scene.background = display
    }
  }

  private fitShadow(): void {
    this.sun.updateMatrixWorld()
    this.sun.shadow.updateMatrices(this.sun)
    const camera = this.sun.shadow.camera
    const box = new THREE.Box3()
    const point = new THREE.Vector3()
    const { bounds, thickness } = this.terrain
    for (const x of [bounds.minX - 0.4, bounds.maxX + 0.4]) for (const y of [bounds.minY - 0.4, bounds.maxY + 0.4]) for (const z of [-thickness, this.layout.height + 1.6]) {
      box.expandByPoint(point.set(x, y, z).applyMatrix4(camera.matrixWorldInverse))
    }
    Object.assign(camera, { left: box.min.x, right: box.max.x, bottom: box.min.y, top: box.max.y, near: Math.max(0.1, -box.max.z - 1), far: -box.min.z + 6 })
    camera.updateProjectionMatrix()
  }

  setAppearance(appearance: WaterAppearance): void {
    const opacity = THREE.MathUtils.clamp(Number.isFinite(appearance.opacity) ? appearance.opacity : 0.72, 0.1, 0.9)
    const water = this.waterMaterial
    if (!appearance.color) {
      water.attenuationColor.set('#e4f4f1')
      water.attenuationDistance = 2.2 + (1 - opacity) * 3
    } else if (appearance.profile === 'aqua') {
      // Spring water over pale stone: clear at the edge, blue-green where it is deep.
      water.attenuationColor.set('#2ba3b0')
      water.attenuationDistance = 0.62 + (1 - opacity) * 1.2
    } else {
      water.attenuationColor.set(appearance.color).lerp(new THREE.Color(0xffffff), 0.18)
      water.attenuationDistance = 0.3 + (1 - opacity) * 1.1
    }
    this.falls.setTint(water.attenuationColor, water.attenuationDistance)
    this.vesselWater.uniforms.uFallTint.value.copy(water.attenuationColor)
    this.vesselWater.uniforms.uFallDepth.value = water.attenuationDistance
    this.channels.setTint(water.attenuationColor, water.attenuationDistance)
  }

  setInflow(enabled: boolean): void {
    this.inflow = enabled
    if (this.state) this.falls.update(this.state, enabled)
  }

  setBasinSnapshot(snapshot: BasinSnapshot): void {
    if (this.disposed || !('garden' in snapshot)) return
    const before = this.state, state = this.state = (snapshot as GardenSnapshot).garden
    if (state.surface.length === this.surfaceData.length) {
      const data = this.surfaceData, source = state.surface
      for (let k = 0; k < source.length; k++) data[k] = THREE.DataUtils.toHalfFloat(source[k])
      this.surfaceTexture.needsUpdate = true
    }
    this.uniforms.uGardenTime.value = state.time
    this.trackWater(state)
    this.falls.update(state, this.inflow)
    this.devices.update(state); this.chain.update(state)
    const floating = this.floaters.update(state.floaters), lifted = this.lotus.update(state)
    this.channels.update(state)
    if (this.devices.moved || this.chain.moved || floating || lifted) this.shadowStale = true
    // Moving machinery casts moving shadows: refresh them at a gentle rate,
    // but at once when time stands still (a restart, a toy dropped in a
    // pause), for no other snapshot may follow.
    if (this.shadowStale && (++this.shadowFrame % this.shadowEvery === 0 || (before && state.time <= before.time))) {
      this.shadowStale = false
      this.sun.shadow.needsUpdate = true
      this.renderer.shadowMap.needsUpdate = true
    }
  }

  updateWater(time: number, style: number): void {
    this.uniforms.uGardenStyle.value = style
    if (!this.state) this.uniforms.uGardenTime.value = time
  }

  /** Where the viewer hears the garden from: the middle of the view and its framed height. */
  listener(): Listener {
    const axes = this.camera.matrixWorld.elements
    return { x: this.target.x, y: this.target.y, z: this.target.z, span: this.cinematic ? this.filmSpan : this.viewSize.y, right: [axes[0], axes[1], axes[2]] }
  }
  private filmSpan = 6

  /** Film the running water in shots (perspective); off returns to the studio view. */
  setCinematic(enabled: boolean): void {
    if (enabled === this.cinematic) return
    this.cinematic = enabled
    this.director.reset()
    if (enabled && this.state) this.filmWater(this.state)
  }

  private filmWater(state: GardenSnapshot['garden']): void {
    const head = this.waterHead(state)
    const shot = this.director.frame(performance.now() / 1000, head ?? this.newestWater(state), head !== null)
    const aspect = this.view ? Math.max(1, this.view.width) / Math.max(1, this.view.height) : 1.5
    const film = this.film
    film.aspect = aspect
    // Keep the framed height, and on narrow screens the framed width too.
    const height = Math.max(shot.height, shot.height * 1.3 / aspect)
    this.filmSpan = height
    const distance = height / 2 / Math.tan(THREE.MathUtils.degToRad(film.fov / 2))
    film.position.copy(shot.target).addScaledVector(shot.direction, distance)
    film.up.set(0, 0, 1)
    film.lookAt(shot.target)
    film.near = Math.max(0.05, distance * 0.05); film.far = distance + 200
    film.updateProjectionMatrix(); film.updateMatrixWorld()
    this.target.copy(shot.target)
    this.viewDirection.copy(shot.direction)
  }

  /** Follow the water (on by default): the camera travels with the newest arrival. */
  setFollow(enabled: boolean): void {
    // Tracking starts from the garden's centre and closes in on the water.
    if (enabled && !this.follow) { this.focus.copy(this.center); this.desired.copy(this.center) }
    this.follow = enabled
    this.focusHeight = enabled ? 1 : 0
    this.applyView()
  }

  /**
   * The newest stretch of the course the water is working through: the tip
   * of a spreading front, or the head of water running down a channel.
   * Returns null once the whole course runs steadily.
   */
  private waterHead(state: GardenSnapshot['garden']): THREE.Vector3 | null {
    const action = chainAction(this.layout, state)
    if (action) return action
    // The newest stretch the water has reached; once it runs steadily the
    // camera eases back out, even if older side bays are still wetting.
    let newest = -1, head: THREE.Vector3 | null = null
    const time = state.time
    this.layout.pools.forEach((pool, i) => {
      const front = state.fronts[i]
      if (front < 0) return
      if (this.started[i] < 0) this.started[i] = time
      if (this.started[i] < newest) return
      newest = this.started[i]
      head = null
      const cells = this.frontCells[i]
      if (front >= FAR || !cells.keys.length) return
      const tip = this.frontTips[i] = frontCell(cells, front, this.frontTips[i])
      head = new THREE.Vector3(cells.points[tip * 2], cells.points[tip * 2 + 1], state.levels[i])
    })
    this.channelPaths.forEach((path, c) => {
      const slot = this.layout.pools.length + c
      let reach = -1
      for (let s = 0; s < PROFILE_SAMPLES; s++) if (state.channelFlow[c * PROFILE_SAMPLES + s] > 0.002) reach = s
      if (reach < 0) return
      if (this.started[slot] < 0) this.started[slot] = time
      if (this.started[slot] < newest) return
      newest = this.started[slot]
      head = null
      if (reach >= PROFILE_SAMPLES - 1) return
      const point = path[Math.round(reach / (PROFILE_SAMPLES - 1) * (path.length - 1))]
      head = new THREE.Vector3(point[0], point[1], point[2])
    })
    return head
  }

  /**
   * Once the water runs steadily: where the newest stretch hands it on (the
   * spout of the last pool reached, or the end of the last channel).
   */
  private newestWater(state: GardenSnapshot['garden']): THREE.Vector3 | null {
    let newest = -1, slot = -1
    this.started.forEach((time, i) => { if (time >= newest && time >= 0) { newest = time; slot = i } })
    if (slot < 0) return null
    const pools = this.layout.pools.length
    if (slot >= pools) {
      const path = this.channelPaths[slot - pools]
      const end = path[path.length - 1]
      return new THREE.Vector3(end[0], end[1], end[2])
    }
    const out = this.layout.edges.find(edge => edge.a === slot && edge.kind !== 'lift')
    const [x, y] = out?.points[0] ?? [this.center.x, this.center.y]
    return new THREE.Vector3(x, y, state.levels[slot])
  }

  private trackWater(state: GardenSnapshot['garden']): void {
    if (state.time < 1e-6 || (this.state && state.fronts.every(front => front < 0))) { this.started.fill(-1); this.frontTips.fill(-1) }
    const now = performance.now() / 1000
    const dt = this.focusTime === null ? 0 : Math.min(0.25, Math.max(0, now - this.focusTime))
    this.focusTime = now
    if (this.cinematic) { this.filmWater(state); return }
    if (!this.follow) { this.applyView(); return }
    const head = this.waterHead(state)
    if (head) {
      // Dead zone: the camera only moves once the water leaves the middle of
      // the frame, then glides just far enough to keep it there. Small jumps
      // of the wetting front never shake the view.
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.orthographic.quaternion)
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.orthographic.quaternion)
      const offset = head.clone().sub(this.desired)
      const zoneX = this.viewSize.x * 0.22, zoneY = this.viewSize.y * 0.2
      const dx = offset.dot(right), dy = offset.dot(up)
      this.desired.addScaledVector(right, dx - THREE.MathUtils.clamp(dx, -zoneX, zoneX))
      this.desired.addScaledVector(up, dy - THREE.MathUtils.clamp(dy, -zoneY, zoneY))
    }
    this.focus.lerp(this.desired, 1 - Math.exp(-dt / 1.1))
    this.applyView()
  }

  private applyView(): void {
    if (!this.view) return
    const { width, height, zoom, panX, panY, orientation } = this.view
    this.frame(width, height, zoom, panX, panY, orientation)
  }

  /** Extent of the island and all that stands on it in the plane of the default view. */
  private measureOverview(): { center: THREE.Vector3; width: number; height: number } {
    const orientation = new SurfaceTrackball().orientation
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(orientation), up = new THREE.Vector3(0, 1, 0).applyQuaternion(orientation), out = new THREE.Vector3(0, 0, 1).applyQuaternion(orientation)
    const { layout, terrain } = this, points: THREE.Vector3[] = []
    for (const [x, y] of terrain.island) points.push(new THREE.Vector3(x, y, 0), new THREE.Vector3(x, y, -terrain.thickness))
    for (const vessel of layout.vessels) for (const region of vessel.footprint) for (const [x, y] of region.outer) points.push(new THREE.Vector3(x, y, vessel.top))
    const { source } = layout
    points.push(new THREE.Vector3(source.tower[0], source.tower[1], source.lipZ + 0.5))
    for (const lift of layout.lifts) if (lift.kind !== 'screw') points.push(new THREE.Vector3(lift.center[0], lift.center[1], lift.hub + lift.radius))
    for (const { kind, at: [x, y], scale, z } of layout.design.plants) points.push(new THREE.Vector3(x, y, (z ?? terrain.height(x, y)) + PLANT_HEIGHT[kind] * scale))
    const box = new THREE.Box2()
    for (const point of points) box.expandByPoint(new THREE.Vector2(point.dot(right), point.dot(up)))
    const middle = box.getCenter(new THREE.Vector2()), size = box.getSize(new THREE.Vector2())
    // The centre lies on the ground, so orbiting turns the island about itself.
    const center = right.multiplyScalar(middle.x).addScaledVector(up, middle.y)
    if (Math.abs(out.z) > 0.2) center.addScaledVector(out, (0.4 - center.z) / out.z)
    return { center, width: size.x, height: size.y }
  }

  updateView(width: number, height: number, zoom: number, panX: number, panY: number, orientation: THREE.Quaternion): void {
    this.view = { width, height, zoom, panX, panY, orientation: orientation.clone() }
    this.frame(width, height, zoom, panX, panY, orientation)
  }

  private frame(width: number, height: number, zoom: number, panX: number, panY: number, orientation: THREE.Quaternion): void {
    if (this.disposed) return
    const aspect = Math.max(1, width) / Math.max(1, height)
    // Frame the whole island as seen from the default angle, with a little
    // air around it; the framing stays fixed while the user orbits so
    // rotation never rescales it.
    const overview = Math.max(this.overview.height * 1.07, this.overview.width * 1.05 / aspect)
    // Following: close in around the travelling water, then ease back out.
    const close = THREE.MathUtils.clamp(this.focusHeight, 0, 1)
    const near = Math.min(overview, Math.max(overview * 0.55, 6.5, 5.2 / aspect))
    const viewHeight = THREE.MathUtils.lerp(overview, near, close) / Math.max(0.1, zoom)
    this.viewSize.set(viewHeight * aspect, viewHeight)
    const offset = new THREE.Vector3(panX, panY, 0).applyQuaternion(orientation)
    this.target.copy(this.overview.center).lerp(this.focus, close).add(offset)
    this.viewDirection.set(0, 0, 1).applyQuaternion(orientation)
    this.orthographic.left = -this.viewSize.x / 2; this.orthographic.right = this.viewSize.x / 2
    this.orthographic.top = viewHeight / 2; this.orthographic.bottom = -viewHeight / 2
    const distance = Math.hypot(this.overview.width, this.overview.height) + 30
    this.orthographic.near = 0.1; this.orthographic.far = distance * 2.2
    this.orthographic.position.copy(this.target).addScaledVector(this.viewDirection, distance)
    this.orthographic.quaternion.copy(orientation)
    this.orthographic.up.set(0, 1, 0).applyQuaternion(orientation)
    this.orthographic.updateProjectionMatrix(); this.orthographic.updateMatrixWorld()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.landscape.dispose(); this.falls.dispose(); this.plants.dispose(); this.lotus.dispose(); this.floaters.dispose(); this.devices.dispose(); this.chain.dispose(); this.channels.dispose()
    for (const geometry of this.geometries) geometry.dispose()
    for (const material of this.materials) material.dispose()
    for (const uniform of [this.uniforms.uGardenField, this.uniforms.uShore, this.uniforms.uFoam, this.uniforms.uRipplesA, this.uniforms.uRipplesB, this.uniforms.uOwner]) uniform.value.dispose()
    this.surfaceTexture.dispose()
    this.environment?.dispose()
    this.renderer.transmissionResolutionScale = 1
    this.sun.shadow.dispose()
    this.scene.clear()
  }
}
