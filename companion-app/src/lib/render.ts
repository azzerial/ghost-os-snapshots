import { H, W } from "./link";

export type RGB = [number, number, number];
export interface Palette { on: RGB; off: RGB }

export const PALETTES: Record<string, Palette> = {
  white: { on: [240, 244, 255], off: [0, 0, 0] },
  amber: { on: [255, 176, 64], off: [12, 6, 0] },
  green: { on: [120, 255, 150], off: [0, 10, 4] },
  paper: { on: [20, 20, 24], off: [236, 234, 226] },
};

export const toHex = (c: RGB) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
export const fromHex = (s: string): RGB => {
  const m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  const v = m ? parseInt(m[1], 16) : 0xffffff;
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};

/** The palette chosen in the main window ("palette" in localStorage: a preset name or custom colours). */
export function loadPalette(): Palette {
  try {
    const raw = localStorage.getItem("palette-v2");
    if (raw) {
      const p = JSON.parse(raw);
      if (Array.isArray(p.on) && Array.isArray(p.off)) return { on: p.on, off: p.off };
    }
  } catch { /* storage unavailable: default */ }
  return PALETTES.white;
}
export function storePalette(p: Palette) {
  try { localStorage.setItem("palette-v2", JSON.stringify(p)); } catch { /* ignore */ }
}

export const lit = (px: Uint8Array, x: number, y: number) =>
  (px[y * (W / 8) + (x >> 3)] & (0x80 >> (x & 7))) !== 0;

/** 1-bpp frame -> 128x64 RGBA ImageData (scaling is done by CSS / drawImage, pixelated). */
export function toImageData(px: Uint8Array, pal: Palette): ImageData {
  const img = new ImageData(W, H);
  const d = img.data;
  for (let y = 0, i = 0; y < H; y++) {
    for (let x = 0; x < W; x++, i += 4) {
      const c = lit(px, x, y) ? pal.on : pal.off;
      d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
    }
  }
  return img;
}

export function drawFrame(canvas: HTMLCanvasElement, px: Uint8Array | null, pal: Palette) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  if (!px) {
    ctx.fillStyle = `rgb(${pal.off.join(",")})`;
    ctx.fillRect(0, 0, W, H);
    return;
  }
  ctx.putImageData(toImageData(px, pal), 0, 0);
}

export function scaledCanvas(px: Uint8Array, pal: Palette, scale: number): HTMLCanvasElement {
  const src = document.createElement("canvas");
  src.width = W; src.height = H;
  drawFrame(src, px, pal);
  const out = document.createElement("canvas");
  out.width = W * scale; out.height = H * scale;
  const ctx = out.getContext("2d")!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0, out.width, out.height);
  return out;
}
