/** Visual controls are independent of the fluid grid and never reset the simulation. */
export type WaterTheme = 'porcelain' | 'glacier' | 'terrace' | 'sage' | 'basalt';
export type WaterLight = 'daylight' | 'golden' | 'studio';

/** The workspace belongs to the studio, not to the selected maze material. */
export const STUDIO_BACKGROUND = '#ffffff';
export const STUDIO_IVORY_BACKGROUND = '#fffdf9';
/** 3D stage: pale stone under a clear sky, and the haze it fades into. */
export const STUDIO_SAND = '#cbdade';
export const STUDIO_HAZE = '#e2eff2';

export interface WaterLook {
  theme: WaterTheme;
  light: WaterLight;
  /** Visual depth multiplier; the fluid solver retains its original solid cells. */
  wallHeight: number;
  /** Explicit wall tint shared by flat and raised-wall views; null uses the material. */
  wallColor?: string | null;
  background2d?: 'white' | 'material';
  wallColor2d?: string;
  gridColor2d?: string;
}

export interface WaterThemePalette {
  id: WaterTheme;
  label: string;
  color: string;
  background: string;
  floor: string;
  wall: string;
  wallSide: string;
  slab: string;
  edge: string;
  accent: string;
  roughness: number;
  metalness: number;
}

// Stored IDs stay as they are; each stands for a stone, by its body colour. The
// basin sculpted from a 2D maze is still glazed: floor and roughness are its own.
export const WATER_THEMES: readonly WaterThemePalette[] = [
  {
    id: 'porcelain', label: '백대리석', color: '#efe7d9', background: STUDIO_BACKGROUND,
    floor: '#f7f5f0', wall: '#efe7d9', wallSide: '#ded2be', slab: '#cdbfa8',
    edge: '#b19f83', accent: '#00c8df', roughness: 0.16, metalness: 0,
  },
  {
    id: 'glacier', label: '청석', color: '#dde3e2', background: STUDIO_BACKGROUND,
    floor: '#eef1f1', wall: '#dde3e2', wallSide: '#c6cfcf', slab: '#b3bec0',
    edge: '#93a1a5', accent: '#00cde8', roughness: 0.13, metalness: 0,
  },
  {
    id: 'terrace', label: '장미사암', color: '#ead0bc', background: STUDIO_BACKGROUND,
    floor: '#f4e9de', wall: '#ead0bc', wallSide: '#d8b8a1', slab: '#c6a28a',
    edge: '#a98069', accent: '#00bed4', roughness: 0.22, metalness: 0,
  },
  {
    id: 'sage', label: '옥석', color: '#d3dbc8', background: STUDIO_BACKGROUND,
    floor: '#eef0e9', wall: '#d3dbc8', wallSide: '#bcc8b2', slab: '#a9b79f',
    edge: '#87997f', accent: '#00c5e8', roughness: 0.18, metalness: 0,
  },
  {
    id: 'basalt', label: '점판암', color: '#77797a', background: STUDIO_BACKGROUND,
    floor: '#eceded', wall: '#77797a', wallSide: '#626567', slab: '#54585a',
    edge: '#414547', accent: '#00d4ec', roughness: 0.18, metalness: 0,
  },
];

/** Walls stored from a former palette (glazed, then dull stone) take the stone that replaced them. */
const FORMER_WALLS: Record<string, WaterTheme> = {
  '#f7f5f0': 'porcelain', '#30baff': 'glacier', '#ff7848': 'terrace', '#19d98b': 'sage', '#397eff': 'basalt',
  '#dccfb9': 'porcelain', '#b7b9b7': 'glacier', '#b69d88': 'terrace', '#9b9f93': 'sage', '#6b6b69': 'basalt',
};

function upgradeWallColor(color: string | null | undefined): string | null | undefined {
  const former = color ? FORMER_WALLS[color.toLowerCase()] : undefined;
  return former ? getWaterTheme(former).wall : color;
}

export const DEFAULT_WATER_LOOK: WaterLook = { theme: 'porcelain', light: 'daylight', wallHeight: 1, background2d: 'white' };

/** Shared direction keeps the fluid highlights, wall bevels and contact shade coherent. */
export const WATER_LIGHTS = {
  // A high, left-hand key lights crowns and shortens cast shadows. Its reflected
  // window shares this direction, with a narrow edge for readable glaze glints.
  daylight: { direction: [-0.72, 0.30, 1.35], color: '#fff9ed', fill: '#eefaff', sky: '#ffffff', ground: '#f0f6f8', intensity: 3.4, ambient: 0.9 },
  golden: { direction: [-0.76, 0.30, 0.60], color: '#ffd5a5', fill: '#eadfe6', sky: '#fff1dc', ground: '#d3ac87', intensity: 2.9, ambient: 0.8 },
  studio: { direction: [0.46, 0.72, 0.96], color: '#f2faff', fill: '#d5e7f0', sky: '#f1f8ff', ground: '#c6d6dd', intensity: 2.5, ambient: 1.0 },
} as const;

export function getWaterTheme(theme: WaterTheme): WaterThemePalette {
  return WATER_THEMES.find((palette) => palette.id === theme) ?? WATER_THEMES[0];
}

export function normalizeWaterLook(next: Partial<WaterLook>, current: WaterLook = DEFAULT_WATER_LOOK): WaterLook {
  return {
    ...(next.wallColor === null || /^#[0-9a-f]{6}$/i.test(next.wallColor ?? '') ? { wallColor: upgradeWallColor(next.wallColor) } : current.wallColor !== undefined ? { wallColor: current.wallColor } : {}),
    wallColor2d: /^#[0-9a-f]{6}$/i.test(next.wallColor2d ?? '') ? next.wallColor2d : current.wallColor2d ?? '#526b7a',
    gridColor2d: /^#[0-9a-f]{6}$/i.test(next.gridColor2d ?? '') ? next.gridColor2d : current.gridColor2d ?? '#dce3e8',
    ...(next.background2d || current.background2d ? { background2d: next.background2d === 'white' || next.background2d === 'material' ? next.background2d : current.background2d } : {}),
    theme: WATER_THEMES.some((palette) => palette.id === next.theme) ? next.theme! : current.theme,
    light: next.light === 'daylight' || next.light === 'golden' || next.light === 'studio' ? next.light : current.light,
    wallHeight: typeof next.wallHeight === 'number' && Number.isFinite(next.wallHeight)
      ? Math.max(0.55, Math.min(1.75, next.wallHeight)) : current.wallHeight,
  };
}
