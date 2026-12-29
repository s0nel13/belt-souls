import * as THREE from 'three';

/**
 * Cached procedural PBR / VFX textures. All maps are generated on offscreen
 * 256x256 canvases; no external image assets are loaded.
 */

const TEXTURE_SIZE = 256;

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

function createSurface(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = TEXTURE_SIZE;
  canvas.height = TEXTURE_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Не удалось создать 2D-контекст для процедурных текстур.');
  }
  return { canvas, ctx };
}

function fillNoise(
  ctx: CanvasRenderingContext2D,
  base: readonly [number, number, number],
  amplitude: number,
  rng: Rng,
  alpha = 255,
): void {
  const size = TEXTURE_SIZE;
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let i = 0; i < size * size; i++) {
    const n = (rng() - 0.5) * 2 * amplitude;
    const o = i * 4;
    data[o] = clampByte(base[0] + n);
    data[o + 1] = clampByte(base[1] + n);
    data[o + 2] = clampByte(base[2] + n);
    data[o + 3] = alpha;
  }
  ctx.putImageData(image, 0, 0);
}

function addLuminanceNoise(ctx: CanvasRenderingContext2D, amplitude: number, rng: Rng): void {
  const size = TEXTURE_SIZE;
  const image = ctx.getImageData(0, 0, size, size);
  const data = image.data;
  for (let i = 0; i < size * size; i++) {
    const n = (rng() - 0.5) * 2 * amplitude;
    const o = i * 4;
    data[o] = clampByte(data[o] + n);
    data[o + 1] = clampByte(data[o + 1] + n);
    data[o + 2] = clampByte(data[o + 2] + n);
  }
  ctx.putImageData(image, 0, 0);
}

function strokeLineTiled(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): void {
  const size = TEXTURE_SIZE;
  for (let ox = -size; ox <= size; ox += size) {
    for (let oy = -size; oy <= size; oy += size) {
      ctx.beginPath();
      ctx.moveTo(x1 + ox, y1 + oy);
      ctx.lineTo(x2 + ox, y2 + oy);
      ctx.stroke();
    }
  }
}

function drawScratches(
  ctx: CanvasRenderingContext2D,
  rng: Rng,
  count: number,
  minLength: number,
  maxLength: number,
  light: string,
  dark: string,
): void {
  const size = TEXTURE_SIZE;
  for (let i = 0; i < count; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const angle = (rng() - 0.5) * 1.4 + (rng() > 0.65 ? 0.9 : 0);
    const length = minLength + rng() * (maxLength - minLength);
    ctx.strokeStyle = rng() > 0.45 ? light : dark;
    ctx.lineWidth = 0.4 + rng() * 1.1;
    strokeLineTiled(ctx, x, y, x + Math.cos(angle) * length, y + Math.sin(angle) * length);
  }
}

function drawPitting(ctx: CanvasRenderingContext2D, rng: Rng, count: number, maxRadius: number): void {
  const size = TEXTURE_SIZE;
  for (let i = 0; i < count; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const r = 0.4 + rng() * maxRadius;
    const shade = rng() > 0.5 ? 22 : 232;
    ctx.fillStyle = `rgba(${shade},${shade},${shade},${0.12 + rng() * 0.3})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawCracks(
  ctx: CanvasRenderingContext2D,
  rng: Rng,
  count: number,
  strokeStyle: string,
  maxWidth: number,
): void {
  const size = TEXTURE_SIZE;
  for (let i = 0; i < count; i++) {
    let x = rng() * size;
    let y = rng() * size;
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = 0.6 + rng() * maxWidth;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y);
    let heading = rng() * Math.PI * 2;
    const segments = 3 + Math.floor(rng() * 5);
    for (let s = 0; s < segments; s++) {
      heading += (rng() - 0.5) * 1.1;
      const step = 6 + rng() * 16;
      x += Math.cos(heading) * step;
      y += Math.sin(heading) * step;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function buildSteelRoughness(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0x51e1);
  fillNoise(ctx, [205, 205, 205], 10, rng);

  // Brushed streaks running along U.
  for (let i = 0; i < 230; i++) {
    const y = rng() * TEXTURE_SIZE;
    const x = rng() * TEXTURE_SIZE;
    const length = 24 + rng() * 130;
    const shade = Math.floor(168 + rng() * 74);
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.1 + rng() * 0.22})`;
    ctx.lineWidth = 0.5 + rng() * 1.2;
    strokeLineTiled(ctx, x, y, x + length, y + (rng() - 0.5) * 1.6);
  }

  drawScratches(ctx, rng, 26, 14, 70, 'rgba(245,245,245,0.4)', 'rgba(120,120,120,0.4)');
  drawPitting(ctx, rng, 700, 1.4);
  return canvas;
}

function buildSteelBump(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0xb0b5);
  fillNoise(ctx, [128, 128, 128], 16, rng);

  for (let i = 0; i < 260; i++) {
    const y = rng() * TEXTURE_SIZE;
    const x = rng() * TEXTURE_SIZE;
    const length = 30 + rng() * 140;
    const shade = rng() > 0.5 ? 178 : 88;
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.12 + rng() * 0.2})`;
    ctx.lineWidth = 0.5 + rng() * 1.3;
    strokeLineTiled(ctx, x, y, x + length, y + (rng() - 0.5) * 1.4);
  }

  drawScratches(ctx, rng, 30, 16, 78, 'rgba(235,235,235,0.5)', 'rgba(30,30,30,0.45)');
  drawPitting(ctx, rng, 850, 1.6);
  return canvas;
}

function drawStoneSlabs(
  ctx: CanvasRenderingContext2D,
  rng: Rng,
  mortarInset: number,
  slabTint: (base: number) => string,
): void {
  const size = TEXTURE_SIZE;
  const rows = 3;
  const cols = 2;
  const rowH = size / rows;
  const colW = size / cols;

  for (let r = 0; r < rows; r++) {
    const offset = (r % 2) * (colW / 2);
    for (let c = -1; c <= cols; c++) {
      const x = c * colW + offset + mortarInset;
      const y = r * rowH + mortarInset;
      const w = colW - mortarInset * 2;
      const h = rowH - mortarInset * 2;
      const shade = 178 + Math.floor(rng() * 28);
      ctx.fillStyle = slabTint(shade);
      for (let wrap = -size; wrap <= size; wrap += size) {
        ctx.fillRect(x + wrap, y, w, h);
      }
    }
  }
}

function buildStoneAlbedo(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0x570e);

  // Dark mortar bed.
  fillNoise(ctx, [64, 68, 76], 14, rng);

  // Warm-neutral slab faces (material color tints them dark in Three.js).
  drawStoneSlabs(ctx, rng, 3, (shade) => {
    const r = clampByte(shade + 4);
    const g = clampByte(shade + 1);
    const b = clampByte(shade + 7);
    return `rgb(${r},${g},${b})`;
  });

  addLuminanceNoise(ctx, 10, rng);

  // Weathering stains and moss-darkened patches.
  for (let i = 0; i < 26; i++) {
    const cx = rng() * TEXTURE_SIZE;
    const cy = rng() * TEXTURE_SIZE;
    const radius = 14 + rng() * 44;
    const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    const dark = rng() > 0.5;
    gradient.addColorStop(0, dark ? 'rgba(44,48,52,0.26)' : 'rgba(215,220,226,0.16)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  }

  // Re-trace seams on top of stains.
  ctx.fillStyle = 'rgba(46,50,58,0.72)';
  const size = TEXTURE_SIZE;
  const rows = 3;
  const cols = 2;
  const rowH = size / rows;
  const colW = size / cols;
  for (let r = 0; r < rows; r++) {
    ctx.fillRect(0, r * rowH - 2, size, 4);
    const offset = (r % 2) * (colW / 2);
    for (let c = 0; c <= cols; c++) {
      const x = (c * colW + offset) % size;
      ctx.fillRect(x - 2, r * rowH, 4, rowH);
    }
  }

  drawCracks(ctx, rng, 20, 'rgba(34,37,44,0.55)', 1.5);
  drawPitting(ctx, rng, 320, 1.6);
  return canvas;
}

function buildStoneRoughness(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0x570f);
  fillNoise(ctx, [224, 224, 224], 9, rng);

  // Rough mortar seams read brighter, slab faces slightly smoother.
  const size = TEXTURE_SIZE;
  const rows = 3;
  const cols = 2;
  const rowH = size / rows;
  const colW = size / cols;
  ctx.fillStyle = 'rgba(248,248,248,0.55)';
  for (let r = 0; r < rows; r++) {
    ctx.fillRect(0, r * rowH - 3, size, 6);
    const offset = (r % 2) * (colW / 2);
    for (let c = 0; c <= cols; c++) {
      const x = (c * colW + offset) % size;
      ctx.fillRect(x - 3, r * rowH, 6, rowH);
    }
  }

  drawStoneSlabs(ctx, rng, 5, (shade) => `rgba(${shade + 14},${shade + 14},${shade + 14},0.35)`);
  for (let i = 0; i < 120; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const radius = 3 + rng() * 18;
    const v = Math.floor(180 + rng() * 65);
    ctx.fillStyle = `rgba(${v},${v},${v},0.12)`;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  drawCracks(ctx, rng, 16, 'rgba(120,120,120,0.5)', 1.4);
  return canvas;
}

function buildStoneBump(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0x5710);

  // Recessed mortar.
  fillNoise(ctx, [42, 42, 42], 14, rng);
  drawStoneSlabs(ctx, rng, 4, (shade) => {
    const v = clampByte(shade + 18);
    return `rgb(${v},${v},${v})`;
  });

  addLuminanceNoise(ctx, 12, rng);
  drawCracks(ctx, rng, 22, 'rgba(24,24,24,0.8)', 1.8);
  drawPitting(ctx, rng, 460, 1.8);

  // Slight lightening along slab centers for rounded relief.
  const gradient = ctx.createLinearGradient(0, 0, 0, TEXTURE_SIZE);
  gradient.addColorStop(0, 'rgba(255,255,255,0.05)');
  gradient.addColorStop(0.5, 'rgba(255,255,255,0.12)');
  gradient.addColorStop(1, 'rgba(255,255,255,0.05)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  return canvas;
}

function weaveField(x: number, y: number): number {
  const u = (x / TEXTURE_SIZE) * Math.PI * 2 * 32;
  const v = (y / TEXTURE_SIZE) * Math.PI * 2 * 32;
  return Math.sin(u) * Math.sin(v);
}

function buildClothRoughness(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0xc107);
  const size = TEXTURE_SIZE;
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const weave = weaveField(x, y);
      const grain = (rng() - 0.5) * 12;
      const value = clampByte(226 - weave * 18 + grain);
      const o = (y * size + x) * 4;
      data[o] = value;
      data[o + 1] = value;
      data[o + 2] = value;
      data[o + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);

  // Frayed fiber streaks.
  for (let i = 0; i < 80; i++) {
    const y = rng() * size;
    const x = rng() * size;
    ctx.strokeStyle = `rgba(170,170,170,${0.08 + rng() * 0.12})`;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 12 + rng() * 26, y + (rng() - 0.5) * 2);
    ctx.stroke();
  }
  return canvas;
}

function buildClothBump(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0xc108);
  const size = TEXTURE_SIZE;
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const weave = weaveField(x, y);
      const grain = (rng() - 0.5) * 22;
      const value = clampByte(128 + weave * 56 + grain);
      const o = (y * size + x) * 4;
      data[o] = value;
      data[o + 1] = value;
      data[o + 2] = value;
      data[o + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function buildLeatherBump(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0x1ea7);
  fillNoise(ctx, [128, 128, 128], 18, rng);

  // Pebbled grain: scattered soft bumps.
  for (let i = 0; i < 420; i++) {
    const x = rng() * TEXTURE_SIZE;
    const y = rng() * TEXTURE_SIZE;
    const r = 2 + rng() * 5;
    const light = rng() > 0.5;
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
    gradient.addColorStop(0, light ? 'rgba(205,205,205,0.35)' : 'rgba(40,40,40,0.32)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Aged leather cracks / creases.
  drawCracks(ctx, rng, 46, 'rgba(18,18,18,0.75)', 2.2);
  drawCracks(ctx, rng, 24, 'rgba(220,220,220,0.25)', 1.2);
  addLuminanceNoise(ctx, 7, rng);
  return canvas;
}

function buildSparkTexture(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const size = TEXTURE_SIZE;
  ctx.clearRect(0, 0, size, size);
  const half = size / 2;
  const gradient = ctx.createRadialGradient(half, half, 0, half, half, half);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.16, 'rgba(255,246,224,0.95)');
  gradient.addColorStop(0.38, 'rgba(255,196,120,0.42)');
  gradient.addColorStop(0.7, 'rgba(255,120,50,0.1)');
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  return canvas;
}

function buildBloodDecalTexture(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0xb100d);
  const size = TEXTURE_SIZE;
  const center = size / 2;
  ctx.clearRect(0, 0, size, size);

  // Central irregular pool.
  for (let i = 0; i < 34; i++) {
    const angle = rng() * Math.PI * 2;
    const dist = Math.sqrt(rng()) * size * 0.13;
    const x = center + Math.cos(angle) * dist;
    const y = center + Math.sin(angle) * dist * 0.85;
    const radius = 8 + rng() * 22;
    const r = clampByte(62 + rng() * 34);
    const g = clampByte(4 + rng() * 9);
    const b = clampByte(6 + rng() * 8);
    ctx.fillStyle = `rgba(${r},${g},${b},${0.5 + rng() * 0.4})`;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  // Radial splatter spikes.
  for (let i = 0; i < 26; i++) {
    const angle = rng() * Math.PI * 2;
    const length = 20 + rng() * 74;
    const width = 1.5 + rng() * 5;
    const x1 = center + Math.cos(angle) * 10;
    const y1 = center + Math.sin(angle) * 10;
    const x2 = center + Math.cos(angle) * length;
    const y2 = center + Math.sin(angle) * length;
    const r = clampByte(52 + rng() * 32);
    ctx.strokeStyle = `rgba(${r},6,8,${0.45 + rng() * 0.35})`;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  // Satellites and droplets.
  for (let i = 0; i < 90; i++) {
    const angle = rng() * Math.PI * 2;
    const dist = 18 + Math.sqrt(rng()) * 100;
    const x = center + Math.cos(angle) * dist;
    const y = center + Math.sin(angle) * dist;
    const radius = 1.2 + rng() * 5.5;
    if (x < radius || y < radius || x > size - radius || y > size - radius) continue;
    const r = clampByte(48 + rng() * 36);
    ctx.fillStyle = `rgba(${r},5,7,${0.35 + rng() * 0.45})`;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  // Dark dried core.
  const core = ctx.createRadialGradient(center, center, 0, center, center, size * 0.16);
  core.addColorStop(0, 'rgba(28,2,4,0.55)');
  core.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = core;
  ctx.fillRect(0, 0, size, size);
  return canvas;
}

export class ProceduralTextures {
  readonly steelRoughness: THREE.CanvasTexture;
  readonly steelBump: THREE.CanvasTexture;
  readonly stoneAlbedo: THREE.CanvasTexture;
  readonly stoneRoughness: THREE.CanvasTexture;
  readonly stoneBump: THREE.CanvasTexture;
  readonly clothRoughness: THREE.CanvasTexture;
  readonly clothBump: THREE.CanvasTexture;
  readonly leatherBump: THREE.CanvasTexture;
  readonly sparkTexture: THREE.CanvasTexture;
  readonly bloodDecalTexture: THREE.CanvasTexture;

  private readonly tracked: THREE.CanvasTexture[] = [];

  constructor() {
    this.steelRoughness = this.register(buildSteelRoughness(), true, false);
    this.steelBump = this.register(buildSteelBump(), true, false);
    this.stoneAlbedo = this.register(buildStoneAlbedo(), true, true);
    this.stoneRoughness = this.register(buildStoneRoughness(), true, false);
    this.stoneBump = this.register(buildStoneBump(), true, false);
    this.clothRoughness = this.register(buildClothRoughness(), true, false);
    this.clothBump = this.register(buildClothBump(), true, false);
    this.leatherBump = this.register(buildLeatherBump(), true, false);
    this.sparkTexture = this.register(buildSparkTexture(), false, true);
    this.bloodDecalTexture = this.register(buildBloodDecalTexture(), false, true);
  }

  private register(canvas: HTMLCanvasElement, repeat: boolean, srgb: boolean): THREE.CanvasTexture {
    const texture = new THREE.CanvasTexture(canvas);
    const wrap = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    texture.wrapS = wrap;
    texture.wrapT = wrap;
    texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.anisotropy = 4;
    texture.needsUpdate = true;
    texture.name = 'procedural';
    this.tracked.push(texture);
    return texture;
  }

  dispose(): void {
    for (const texture of this.tracked) {
      texture.dispose();
    }
    this.tracked.length = 0;
  }
}
