// PNG / GIF / MP4 from recorded frames. MP4 uses ffmpeg.wasm bundled with the app (no network).
import { GIFEncoder } from "gifenc";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import coreURL from "@ffmpeg/core?url";
import wasmURL from "@ffmpeg/core/wasm?url";
import { Frame, H, W } from "./link";
import { lit, Palette, scaledCanvas } from "./render";

export async function pngBytes(px: Uint8Array, pal: Palette, scale: number): Promise<Uint8Array> {
  const c = scaledCanvas(px, pal, scale);
  const blob: Blob = await new Promise((ok, err) => c.toBlob((b) => (b ? ok(b) : err(new Error("PNG encode failed"))), "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}

/** Palette indices (0 = off, 1 = on) at the output size. */
function indices(px: Uint8Array, scale: number): Uint8Array {
  const w = W * scale, h = H * scale;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = (y / scale) | 0;
    for (let x = 0; x < w; x++) out[y * w + x] = lit(px, (x / scale) | 0, sy) ? 1 : 0;
  }
  return out;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Frame durations from the device clock; identical neighbours merged. */
function timeline(frames: Frame[], fps: number): { px: Uint8Array; ms: number }[] {
  const out: { px: Uint8Array; ms: number }[] = [];
  for (let i = 0; i < frames.length; i++) {
    const next = frames[i + 1];
    const ms = next ? Math.max(1, next.tMs - frames[i].tMs) : Math.round(1000 / fps);
    const last = out[out.length - 1];
    if (last && same(last.px, frames[i].px)) last.ms += ms;
    else out.push({ px: frames[i].px, ms });
  }
  return out;
}

export async function gifBytes(frames: Frame[], pal: Palette, scale: number, fps: number,
                               onProgress?: (p: number) => void): Promise<Uint8Array> {
  const gif = GIFEncoder();
  const tl = timeline(frames, fps);
  const palette = [pal.off, pal.on];
  for (let i = 0; i < tl.length; i++) {
    // GIF delays are in 10 ms steps; gifenc takes ms and rounds
    gif.writeFrame(indices(tl[i].px, scale), W * scale, H * scale, { palette, delay: Math.max(20, tl[i].ms), repeat: 0 });
    if (i % 20 === 0) { onProgress?.(i / tl.length); await new Promise((r) => setTimeout(r)); }
  }
  gif.finish();
  onProgress?.(1);
  return gif.bytes();
}

let ffmpeg: FFmpeg | null = null;
async function getFFmpeg(): Promise<FFmpeg> {
  if (!ffmpeg) {
    const f = new FFmpeg();
    await f.load({ coreURL, wasmURL });
    ffmpeg = f;
  }
  return ffmpeg;
}

export interface AudioTrack { wav: Uint8Array; startHostMs: number }

/** Largest absolute 16-bit sample of a PCM WAV (0 = silent: macOS gave the app no audio). */
export function wavPeak(wav: Uint8Array): number {
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let o = 12, peak = 0;
  while (o + 8 <= wav.length) {                                   // find the "data" chunk
    const id = String.fromCharCode(wav[o], wav[o + 1], wav[o + 2], wav[o + 3]), size = dv.getUint32(o + 4, true);
    if (id === "data") {
      const end = Math.min(wav.length, o + 8 + size) & ~1;
      for (let i = o + 8; i < end; i += 2) { const v = Math.abs(dv.getInt16(i, true)); if (v > peak) peak = v; }
      return peak;
    }
    o += 8 + size + (size & 1);
  }
  return 0;
}

/** H.264 MP4 at a constant rate: each output frame shows the latest device frame at that time.
 *  With audio, frames are placed on the app clock (hostMs) the audio recording shares. */
export async function mp4Bytes(frames: Frame[], pal: Palette, scale: number, fps: number,
                               onProgress?: (p: number) => void, audio?: AudioTrack): Promise<Uint8Array> {
  if (!frames.length) throw new Error("nothing recorded");
  const f = await getFFmpeg();
  const ts = (fr: Frame) => (audio ? fr.hostMs : fr.tMs);
  const t0 = ts(frames[0]);
  const dur = ts(frames[frames.length - 1]) - t0 + Math.round(1000 / fps);
  const n = Math.max(1, Math.round((dur * fps) / 1000));
  const raw = new Uint8Array(n * W * H * 3);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const t = t0 + (i * 1000) / fps;
    while (k + 1 < frames.length && ts(frames[k + 1]) <= t) k++;
    const px = frames[k].px;
    let o = i * W * H * 3;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++, o += 3) {
      const c = lit(px, x, y) ? pal.on : pal.off;
      raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2];
    }
  }
  const onFF = ({ progress }: { progress: number }) => onProgress?.(Math.max(0, Math.min(1, progress)));
  f.on("progress", onFF);
  try {
    await f.writeFile("in.rgb", raw);
    const args = ["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", String(fps), "-i", "in.rgb"];
    if (audio) {
      await f.writeFile("in.wav", audio.wav);
      const off = (audio.startHostMs - t0) / 1000;               // > 0: audio starts after the first frame
      if (off >= 0) args.push("-itsoffset", off.toFixed(3), "-i", "in.wav");
      else args.push("-ss", (-off).toFixed(3), "-i", "in.wav");
      // stereo AAC: a multi-channel USB input otherwise makes a track many players won't play
      args.push("-map", "0:v", "-map", "1:a", "-ac", "2", "-c:a", "aac", "-b:a", "192k", "-shortest");
    }
    args.push("-vf", `scale=${W * scale}:${H * scale}:flags=neighbor,format=yuv420p`,
              "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-movflags", "+faststart", "out.mp4");
    const code = await f.exec(args);
    if (code !== 0) throw new Error(`ffmpeg exited with ${code}`);
    const data = await f.readFile("out.mp4");
    if (typeof data === "string") throw new Error("unexpected ffmpeg output");
    return data;
  } finally {
    f.off("progress", onFF);
    await f.deleteFile("in.rgb").catch(() => {});
    if (audio) await f.deleteFile("in.wav").catch(() => {});
    await f.deleteFile("out.mp4").catch(() => {});
  }
}

export function stamp(): string {
  const d = new Date();
  const p = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}
