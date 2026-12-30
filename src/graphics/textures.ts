import * as THREE from 'three';

/**
 * Cached procedural PBR / VFX textures. Surface maps are generated on offscreen
 * 512x512 canvases (spark/blood decals stay 256x256); no external image assets
 * are loaded.
 */

const TEXTURE_SIZE = 512;
const VFX_TEXTURE_SIZE = 256;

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

function createSurface(
  size: number = TEXTURE_SIZE,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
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
  const size = ctx.canvas.width;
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
  const size = ctx.canvas.width;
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
  const size = ctx.canvas.width;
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
  const size = ctx.canvas.width;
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
  const size = ctx.canvas.width;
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
  const size = ctx.canvas.width;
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
      const step = (6 + rng() * 16) * (size / 256);
      x += Math.cos(heading) * step;
      y += Math.sin(heading) * step;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

/**
 * Sobel tangent-space normal map generator from a grayscale height canvas.
 * Tile-wrapped sampling keeps normal maps seamless under RepeatWrapping.
 */
function heightCanvasToNormalCanvas(heightCanvas: HTMLCanvasElement, strength: number): HTMLCanvasElement {
  const width = heightCanvas.width;
  const height = heightCanvas.height;
  const result = document.createElement('canvas');
  result.width = width;
  result.height = height;
  const outCtx = result.getContext('2d');
  const srcCtx = heightCanvas.getContext('2d', { willReadFrequently: true });
  if (!outCtx || !srcCtx) {
    throw new Error('Не удалось создать 2D-контекст для генератора normal map.');
  }
  const src = srcCtx.getImageData(0, 0, width, height).data;
  const out = outCtx.createImageData(width, height);
  const data = out.data;
  const s = Number.isFinite(strength) && strength > 0 ? strength : 1;

  const sample = (x: number, y: number): number => {
    const wx = ((x % width) + width) % width;
    const wy = ((y % height) + height) % height;
    const idx = (wy * width + wx) * 4;
    return (src[idx] * 0.299 + src[idx + 1] * 0.587 + src[idx + 2] * 0.114) / 255;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const tl = sample(x - 1, y - 1);
      const t = sample(x, y - 1);
      const tr = sample(x + 1, y - 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b = sample(x, y + 1);
      const br = sample(x + 1, y + 1);

      const gx = tr + 2 * r + br - (tl + 2 * l + bl);
      const gy = bl + 2 * b + br - (tl + 2 * t + tr);
      const nx = -gx * s;
      const ny = gy * s;
      const invLen = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      const o = (y * width + x) * 4;
      data[o] = clampByte((nx * invLen * 0.5 + 0.5) * 255);
      data[o + 1] = clampByte((ny * invLen * 0.5 + 0.5) * 255);
      data[o + 2] = clampByte((invLen * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  outCtx.putImageData(out, 0, 0);
  return result;
}

function buildSteelRoughness(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const size = canvas.width;
  const rng = mulberry32(0x51e1);
  fillNoise(ctx, [205, 205, 205], 10, rng);

  // Brushed streaks running along U.
  for (let i = 0; i < 440; i++) {
    const y = rng() * size;
    const x = rng() * size;
    const length = (24 + rng() * 130) * (size / 256);
    const shade = Math.floor(168 + rng() * 74);
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.1 + rng() * 0.22})`;
    ctx.lineWidth = 0.5 + rng() * 1.2;
    strokeLineTiled(ctx, x, y, x + length, y + (rng() - 0.5) * 1.6);
  }

  drawScratches(ctx, rng, 40, 14, 70, 'rgba(245,245,245,0.4)', 'rgba(120,120,120,0.4)');
  drawPitting(ctx, rng, 1600, 1.6);
  return canvas;
}

function buildSteelBump(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const size = canvas.width;
  const rng = mulberry32(0xb0b5);
  fillNoise(ctx, [128, 128, 128], 16, rng);

  for (let i = 0; i < 500; i++) {
    const y = rng() * size;
    const x = rng() * size;
    const length = (30 + rng() * 140) * (size / 256);
    const shade = rng() > 0.5 ? 178 : 88;
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.12 + rng() * 0.2})`;
    ctx.lineWidth = 0.5 + rng() * 1.3;
    strokeLineTiled(ctx, x, y, x + length, y + (rng() - 0.5) * 1.4);
  }

  drawScratches(ctx, rng, 48, 16, 78, 'rgba(235,235,235,0.5)', 'rgba(30,30,30,0.45)');
  drawPitting(ctx, rng, 1900, 1.8);
  return canvas;
}

function buildSteelHeight(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const size = canvas.width;
  const rng = mulberry32(0x57ee1);
  fillNoise(ctx, [128, 128, 128], 14, rng);

  // Fine brushed directional grain.
  for (let i = 0; i < 620; i++) {
    const y = rng() * size;
    const x = rng() * size;
    const length = (40 + rng() * 190) * (size / 256);
    const shade = rng() > 0.5 ? 168 : 90;
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.1 + rng() * 0.22})`;
    ctx.lineWidth = 0.5 + rng() * 1.1;
    strokeLineTiled(ctx, x, y, x + length, y + (rng() - 0.5) * 1.2);
  }

  // Hammer dents: soft concave depressions with a raised lip.
  for (let i = 0; i < 26; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const radius = 10 + rng() * 22;
    const dent = ctx.createRadialGradient(x, y, 0, x, y, radius);
    dent.addColorStop(0, 'rgba(28,28,28,0.5)');
    dent.addColorStop(0.72, 'rgba(70,70,70,0.2)');
    dent.addColorStop(0.9, 'rgba(232,232,232,0.35)');
    dent.addColorStop(1, 'rgba(128,128,128,0)');
    ctx.fillStyle = dent;
    for (let ox = -size; ox <= size; ox += size) {
      for (let oy = -size; oy <= size; oy += size) {
        ctx.beginPath();
        ctx.arc(x + ox, y + oy, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Deep battle scratches and nicks.
  drawScratches(ctx, rng, 68, 20, 110, 'rgba(238,238,238,0.55)', 'rgba(22,22,22,0.6)');
  drawPitting(ctx, rng, 1500, 1.8);
  addLuminanceNoise(ctx, 8, rng);
  return canvas;
}

function drawStoneSlabs(
  ctx: CanvasRenderingContext2D,
  rng: Rng,
  mortarInset: number,
  slabTint: (base: number) => string,
): void {
  const size = ctx.canvas.width;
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
  const size = canvas.width;
  const rng = mulberry32(0x570e);

  // Dark weathered mortar bed #363a42.
  fillNoise(ctx, [54, 58, 66], 10, rng);

  const rows = 3;
  const cols = 2;
  const rowH = size / rows;
  const colW = size / cols;
  const mortarInset = 5;

  // Weathered medieval castle block faces with strong block-to-block tonal
  // variation between #92969f and #c4c7ce.
  for (let r = 0; r < rows; r++) {
    const offset = (r % 2) * (colW / 2);
    for (let c = -1; c <= cols; c++) {
      const t = rng();
      const hueShift = (rng() - 0.5) * 16;
      const rCol = clampByte(146 + t * 50 + hueShift);
      const gCol = clampByte(150 + t * 49 + hueShift * 0.35);
      const bCol = clampByte(159 + t * 47 - hueShift * 0.5);
      const x = c * colW + offset + mortarInset;
      const y = r * rowH + mortarInset;
      const w = colW - mortarInset * 2;
      const h = rowH - mortarInset * 2;
      ctx.fillStyle = `rgb(${rCol},${gCol},${bCol})`;
      for (let wrap = -size; wrap <= size; wrap += size) {
        ctx.fillRect(x + wrap, y, w, h);
      }
      // Faint inner edge highlight for chiseled block borders.
      ctx.strokeStyle = `rgba(228,231,237,0.16)`;
      ctx.lineWidth = 2;
      for (let wrap = -size; wrap <= size; wrap += size) {
        ctx.strokeRect(x + wrap + 1.5, y + 1.5, w - 3, h - 3);
      }
    }
  }

  addLuminanceNoise(ctx, 12, rng);

  // Soot, moss and pale mineral stains (wrapped so tiling stays seamless).
  for (let i = 0; i < 40; i++) {
    const cx = rng() * size;
    const cy = rng() * size;
    const radius = (18 + rng() * 58) * (size / 256);
    const kind = rng();
    const color =
      kind < 0.38
        ? 'rgba(42,46,52,0.24)'
        : kind < 0.68
          ? 'rgba(72,84,66,0.2)'
          : 'rgba(226,230,236,0.15)';
    for (let ox = -size; ox <= size; ox += size) {
      for (let oy = -size; oy <= size; oy += size) {
        const gradient = ctx.createRadialGradient(cx + ox, cy + oy, 0, cx + ox, cy + oy, radius);
        gradient.addColorStop(0, color);
        gradient.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = gradient;
        ctx.fillRect(cx + ox - radius, cy + oy - radius, radius * 2, radius * 2);
      }
    }
  }

  // Re-trace recessed weathered mortar seams #363a42.
  const seam = 10;
  ctx.fillStyle = 'rgba(54,58,66,0.9)';
  for (let r = 0; r < rows; r++) {
    ctx.fillRect(0, r * rowH - seam / 2, size, seam);
    const offset = (r % 2) * (colW / 2);
    for (let c = 0; c <= cols; c++) {
      const x = (((c * colW + offset) % size) + size) % size;
      ctx.fillRect(x - seam / 2, r * rowH, seam, rowH);
      if (x - seam / 2 < 0) {
        ctx.fillRect(x - seam / 2 + size, r * rowH, seam, rowH);
      }
    }
  }
  // Soft mortar edge shadow on the adjoining stone faces.
  ctx.strokeStyle = 'rgba(44,48,56,0.32)';
  ctx.lineWidth = 3;
  for (let r = 0; r < rows; r++) {
    ctx.beginPath();
    ctx.moveTo(0, r * rowH + seam / 2 + 1.5);
    ctx.lineTo(size, r * rowH + seam / 2 + 1.5);
    ctx.stroke();
  }

  drawCracks(ctx, rng, 28, 'rgba(44,48,56,0.62)', 2.2);
  drawPitting(ctx, rng, 900, 2.2);
  return canvas;
}

function buildStoneRoughness(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const size = canvas.width;
  const rng = mulberry32(0x570f);
  fillNoise(ctx, [224, 224, 224], 9, rng);

  // Rough mortar seams read brighter, slab faces slightly smoother.
  const rows = 3;
  const cols = 2;
  const rowH = size / rows;
  const colW = size / cols;
  const seam = 10;
  ctx.fillStyle = 'rgba(248,248,248,0.55)';
  for (let r = 0; r < rows; r++) {
    ctx.fillRect(0, r * rowH - seam / 2, size, seam);
    const offset = (r % 2) * (colW / 2);
    for (let c = 0; c <= cols; c++) {
      const x = (((c * colW + offset) % size) + size) % size;
      ctx.fillRect(x - seam / 2, r * rowH, seam, rowH);
      if (x - seam / 2 < 0) {
        ctx.fillRect(x - seam / 2 + size, r * rowH, seam, rowH);
      }
    }
  }

  drawStoneSlabs(ctx, rng, 6, (shade) => `rgba(${shade + 14},${shade + 14},${shade + 14},0.35)`);
  for (let i = 0; i < 220; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const radius = (3 + rng() * 18) * (size / 256);
    const v = Math.floor(180 + rng() * 65);
    ctx.fillStyle = `rgba(${v},${v},${v},0.12)`;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  drawCracks(ctx, rng, 24, 'rgba(120,120,120,0.5)', 1.6);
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
  const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);
  gradient.addColorStop(0, 'rgba(255,255,255,0.05)');
  gradient.addColorStop(0.5, 'rgba(255,255,255,0.12)');
  gradient.addColorStop(1, 'rgba(255,255,255,0.05)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas;
}

function buildStoneHeight(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const size = canvas.width;
  const rng = mulberry32(0x5711);

  // Deep recessed mortar base.
  fillNoise(ctx, [30, 30, 30], 12, rng);

  const rows = 3;
  const cols = 2;
  const rowH = size / rows;
  const colW = size / cols;
  const mortarInset = 5;

  for (let r = 0; r < rows; r++) {
    const offset = (r % 2) * (colW / 2);
    for (let c = -1; c <= cols; c++) {
      const x = c * colW + offset + mortarInset;
      const y = r * rowH + mortarInset;
      const w = colW - mortarInset * 2;
      const h = rowH - mortarInset * 2;
      const base = 168 + Math.floor(rng() * 32);
      for (let wrap = -size; wrap <= size; wrap += size) {
        // Beveled slab face: bright raised center cascading to darker chiseled edges.
        const gradient = ctx.createLinearGradient(x + wrap, y, x + wrap + w, y + h);
        gradient.addColorStop(0, `rgb(${clampByte(base + 34)},${clampByte(base + 34)},${clampByte(base + 34)})`);
        gradient.addColorStop(0.45, `rgb(${base},${base},${base})`);
        gradient.addColorStop(1, `rgb(${clampByte(base - 36)},${clampByte(base - 36)},${clampByte(base - 36)})`);
        ctx.fillStyle = gradient;
        ctx.fillRect(x + wrap, y, w, h);

        // Crisp edge bevel highlight/shadow just inside the mortar.
        ctx.strokeStyle = 'rgba(248,248,248,0.4)';
        ctx.lineWidth = 2.5;
        ctx.strokeRect(x + wrap + 2, y + 2, w - 4, h - 4);
        ctx.strokeStyle = 'rgba(18,18,18,0.55)';
        ctx.lineWidth = 3;
        ctx.strokeRect(x + wrap + 0.5, y + 0.5, w - 1, h - 1);
      }
    }
  }

  // Chisel tooling marks across the stone faces.
  for (let i = 0; i < 520; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const angle = rng() * Math.PI * 2;
    const length = 3 + rng() * 15;
    const shade = rng() > 0.5 ? 216 : 60;
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.14 + rng() * 0.24})`;
    ctx.lineWidth = 0.6 + rng() * 1.2;
    strokeLineTiled(ctx, x, y, x + Math.cos(angle) * length, y + Math.sin(angle) * length);
  }

  addLuminanceNoise(ctx, 10, rng);
  // Deep cracks carve dark grooves into the normal map.
  drawCracks(ctx, rng, 26, 'rgba(12,12,12,0.9)', 2.6);
  drawPitting(ctx, rng, 700, 2.0);
  return canvas;
}

function weaveField(x: number, y: number, size: number): number {
  const u = (x / size) * Math.PI * 2 * 32;
  const v = (y / size) * Math.PI * 2 * 32;
  return Math.sin(u) * Math.sin(v);
}

function buildClothRoughness(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0xc107);
  const size = canvas.width;
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const weave = weaveField(x, y, size);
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
  for (let i = 0; i < 160; i++) {
    const y = rng() * size;
    const x = rng() * size;
    ctx.strokeStyle = `rgba(170,170,170,${0.08 + rng() * 0.12})`;
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + (12 + rng() * 26) * (size / 256), y + (rng() - 0.5) * 2);
    ctx.stroke();
  }
  return canvas;
}

function buildClothBump(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const rng = mulberry32(0xc108);
  const size = canvas.width;
  const image = ctx.createImageData(size, size);
  const data = image.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const weave = weaveField(x, y, size);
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
  const size = canvas.width;
  const rng = mulberry32(0x1ea7);
  fillNoise(ctx, [128, 128, 128], 18, rng);

  // Pebbled grain: scattered soft bumps.
  for (let i = 0; i < 850; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const r = (2 + rng() * 5) * (size / 256);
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
  drawCracks(ctx, rng, 74, 'rgba(18,18,18,0.75)', 2.4);
  drawCracks(ctx, rng, 36, 'rgba(220,220,220,0.25)', 1.3);
  addLuminanceNoise(ctx, 7, rng);
  return canvas;
}

function buildSparkTexture(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface(VFX_TEXTURE_SIZE);
  const size = canvas.width;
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
  const { canvas, ctx } = createSurface(VFX_TEXTURE_SIZE);
  const rng = mulberry32(0xb100d);
  const size = canvas.width;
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

function buildBannerAlbedo(): HTMLCanvasElement {
  const { canvas, ctx } = createSurface(TEXTURE_SIZE);
  const rng = mulberry32(4177);

  // Rich weathered crimson-burgundy wool base with vertical soot darkening.
  const grad = ctx.createLinearGradient(0, 0, 0, TEXTURE_SIZE);
  grad.addColorStop(0, '#5e1a21');
  grad.addColorStop(0.55, '#4c141a');
  grad.addColorStop(0.84, '#2d0b0f');
  grad.addColorStop(1, '#1a0709');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);

  // Woven linen warp/weft thread grain.
  for (let y = 0; y < TEXTURE_SIZE; y += 3) {
    ctx.fillStyle = y % 6 === 0 ? 'rgba(255,220,210,0.04)' : 'rgba(0,0,0,0.08)';
    ctx.fillRect(0, y, TEXTURE_SIZE, 1);
  }
  for (let x = 0; x < TEXTURE_SIZE; x += 4) {
    ctx.fillStyle = x % 8 === 0 ? 'rgba(255,215,200,0.03)' : 'rgba(0,0,0,0.06)';
    ctx.fillRect(x, 0, 1, TEXTURE_SIZE);
  }

  // Subtle dark soot/age mottling across the fabric.
  for (let i = 0; i < 48; i++) {
    const x = rng() * TEXTURE_SIZE;
    const y = rng() * TEXTURE_SIZE;
    const r = 28 + rng() * 90;
    const blot = ctx.createRadialGradient(x, y, 0, x, y, r);
    blot.addColorStop(0, `rgba(10,4,5,${0.08 + rng() * 0.2})`);
    blot.addColorStop(1, 'rgba(10,4,5,0)');
    ctx.fillStyle = blot;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // Tarnished antique gold embroidered side borders & top hem band.
  ctx.fillStyle = 'rgba(176,138,68,0.82)';
  ctx.fillRect(22, 0, 14, TEXTURE_SIZE);
  ctx.fillRect(TEXTURE_SIZE - 36, 0, 14, TEXTURE_SIZE);
  ctx.fillStyle = 'rgba(140,104,46,0.55)';
  ctx.fillRect(46, 0, 5, TEXTURE_SIZE);
  ctx.fillRect(TEXTURE_SIZE - 51, 0, 5, TEXTURE_SIZE);
  ctx.fillStyle = 'rgba(170,132,64,0.72)';
  ctx.fillRect(0, 18, TEXTURE_SIZE, 12);

  // Subtle stitched diamond motif down both gold borders.
  ctx.fillStyle = 'rgba(66,18,22,0.7)';
  for (let y = 36; y < TEXTURE_SIZE; y += 28) {
    ctx.fillRect(26, y, 6, 6);
    ctx.fillRect(TEXTURE_SIZE - 32, y, 6, 6);
  }

  // Centered faded gothic sword-cross heraldic crest.
  const cx = TEXTURE_SIZE * 0.5;
  const cy = TEXTURE_SIZE * 0.36;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = 'rgba(182,142,72,0.72)';
  ctx.strokeStyle = 'rgba(54,32,14,0.65)';
  ctx.lineWidth = 3;

  // Vertical diamond blade / spear.
  ctx.beginPath();
  ctx.moveTo(0, -108);
  ctx.lineTo(18, -56);
  ctx.lineTo(12, 128);
  ctx.lineTo(0, 152);
  ctx.lineTo(-12, 128);
  ctx.lineTo(-18, -56);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Horizontal gothic cross-bar.
  ctx.beginPath();
  ctx.moveTo(-88, -28);
  ctx.lineTo(-32, -16);
  ctx.lineTo(32, -16);
  ctx.lineTo(88, -28);
  ctx.lineTo(68, 4);
  ctx.lineTo(-68, 4);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Center ring.
  ctx.beginPath();
  ctx.arc(0, -8, 36, 0, Math.PI * 2);
  ctx.lineWidth = 8;
  ctx.strokeStyle = 'rgba(182,142,72,0.68)';
  ctx.stroke();
  ctx.restore();

  // Frayed soot gradient on the lower torn tails.
  const tearGrad = ctx.createLinearGradient(0, TEXTURE_SIZE * 0.72, 0, TEXTURE_SIZE);
  tearGrad.addColorStop(0, 'rgba(0,0,0,0)');
  tearGrad.addColorStop(1, 'rgba(8,5,5,0.62)');
  ctx.fillStyle = tearGrad;
  ctx.fillRect(0, TEXTURE_SIZE * 0.72, TEXTURE_SIZE, TEXTURE_SIZE * 0.28);

  addLuminanceNoise(ctx, 10, rng);
  return canvas;
}

function buildCoalTextures(): { albedo: HTMLCanvasElement; emissive: HTMLCanvasElement } {
  const { canvas: albedo, ctx: aCtx } = createSurface(VFX_TEXTURE_SIZE);
  const { canvas: emissive, ctx: eCtx } = createSurface(VFX_TEXTURE_SIZE);
  const rng = mulberry32(9913);

  fillNoise(aCtx, [26, 22, 22], 14, rng);
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, VFX_TEXTURE_SIZE, VFX_TEXTURE_SIZE);

  // Dark ash-crusted chunks.
  for (let i = 0; i < 65; i++) {
    const x = rng() * VFX_TEXTURE_SIZE;
    const y = rng() * VFX_TEXTURE_SIZE;
    const r = 8 + rng() * 20;
    const v = 16 + Math.floor(rng() * 34);
    aCtx.fillStyle = `rgb(${v},${v - 2},${v - 2})`;
    aCtx.beginPath();
    aCtx.arc(x, y, r, 0, Math.PI * 2);
    aCtx.fill();
  }

  // Branching glowing molten ember fissures underneath the ash.
  eCtx.lineCap = 'round';
  for (let i = 0; i < 34; i++) {
    let x = rng() * VFX_TEXTURE_SIZE;
    let y = rng() * VFX_TEXTURE_SIZE;
    const angle0 = rng() * Math.PI * 2;
    const segs = 3 + Math.floor(rng() * 4);
    eCtx.strokeStyle = rng() > 0.35 ? 'rgba(255,92,16,0.9)' : 'rgba(255,176,58,0.95)';
    eCtx.lineWidth = 1.5 + rng() * 3.4;
    aCtx.strokeStyle = 'rgba(255,100,24,0.65)';
    aCtx.lineWidth = 2.0 + rng() * 2.5;
    eCtx.beginPath();
    aCtx.beginPath();
    eCtx.moveTo(x, y);
    aCtx.moveTo(x, y);
    for (let s = 0; s < segs; s++) {
      const ang = angle0 + (rng() - 0.5) * 1.1;
      const len = 8 + rng() * 18;
      x += Math.cos(ang) * len;
      y += Math.sin(ang) * len;
      eCtx.lineTo(x, y);
      aCtx.lineTo(x, y);
    }
    eCtx.stroke();
    aCtx.stroke();
  }
  return { albedo, emissive };
}

export class ProceduralTextures {
  readonly steelRoughness: THREE.CanvasTexture;
  readonly steelBump: THREE.CanvasTexture;
  readonly steelNormal: THREE.CanvasTexture;
  readonly stoneAlbedo: THREE.CanvasTexture;
  readonly stoneRoughness: THREE.CanvasTexture;
  readonly stoneBump: THREE.CanvasTexture;
  readonly stoneNormal: THREE.CanvasTexture;
  readonly clothRoughness: THREE.CanvasTexture;
  readonly clothBump: THREE.CanvasTexture;
  readonly bannerAlbedo: THREE.CanvasTexture;
  readonly coalAlbedo: THREE.CanvasTexture;
  readonly coalEmissive: THREE.CanvasTexture;
  readonly leatherBump: THREE.CanvasTexture;
  readonly leatherNormal: THREE.CanvasTexture;
  readonly sparkTexture: THREE.CanvasTexture;
  readonly bloodDecalTexture: THREE.CanvasTexture;

  private readonly tracked: THREE.CanvasTexture[] = [];

  constructor() {
    const leatherHeight = buildLeatherBump();
    const coal = buildCoalTextures();
    this.steelRoughness = this.register(buildSteelRoughness(), true, false);
    this.steelBump = this.register(buildSteelBump(), true, false);
    this.steelNormal = this.register(heightCanvasToNormalCanvas(buildSteelHeight(), 0.85), true, false);
    this.stoneAlbedo = this.register(buildStoneAlbedo(), true, true);
    this.stoneRoughness = this.register(buildStoneRoughness(), true, false);
    this.stoneBump = this.register(buildStoneBump(), true, false);
    this.stoneNormal = this.register(heightCanvasToNormalCanvas(buildStoneHeight(), 0.8), true, false);
    this.clothRoughness = this.register(buildClothRoughness(), true, false);
    this.clothBump = this.register(buildClothBump(), true, false);
    this.bannerAlbedo = this.register(buildBannerAlbedo(), false, true);
    this.coalAlbedo = this.register(coal.albedo, true, true);
    this.coalEmissive = this.register(coal.emissive, true, true);
    this.leatherBump = this.register(leatherHeight, true, false);
    this.leatherNormal = this.register(heightCanvasToNormalCanvas(leatherHeight, 0.85), true, false);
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
