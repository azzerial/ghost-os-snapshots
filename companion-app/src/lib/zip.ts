// Minimal .zip writer / reader for plugin backups: deflate through the webview's own
// CompressionStream("deflate-raw") (stored when it isn't there or doesn't help), CRC-32, UTF-8
// names. Reads stored and deflated entries; no ZIP64, no encryption.

export interface ZipEntry { name: string; data: Uint8Array }

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const G = globalThis as any;
async function pipe(b: Uint8Array, stream: unknown): Promise<Uint8Array> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = (new Blob([b.slice().buffer as ArrayBuffer]).stream() as any).pipeThrough(stream);
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function deflate(b: Uint8Array): Promise<Uint8Array | null> {
  if (!G.CompressionStream) return null;
  try { return await pipe(b, new G.CompressionStream("deflate-raw")); } catch { return null; }
}
async function inflate(b: Uint8Array): Promise<Uint8Array> {
  if (!G.DecompressionStream) throw new Error("this system can't read compressed .zip entries");
  return pipe(b, new G.DecompressionStream("deflate-raw"));
}

function dosTime(d: Date): [number, number] {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

/** The .zip file of these entries (names use '/'). */
export async function zipBytes(entries: ZipEntry[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const [time, date] = dosTime(new Date());
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let off = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const z = await deflate(e.data);
    const deflated = !!z && z.length < e.data.length;
    const body = deflated ? z! : e.data;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
    h.setUint16(8, deflated ? 8 : 0, true); h.setUint16(10, time, true); h.setUint16(12, date, true);
    h.setUint32(14, crc, true); h.setUint32(18, body.length, true); h.setUint32(22, e.data.length, true);
    h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), name, body);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 0x031e, true); c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true); c.setUint16(10, deflated ? 8 : 0, true);
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
    c.setUint32(20, body.length, true); c.setUint32(24, e.data.length, true);
    c.setUint16(28, name.length, true); c.setUint32(38, (0o100644 << 16) >>> 0, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

/** The files of a .zip (folders skipped). Throws on what it can't read. */
export async function unzipBytes(zip: Uint8Array): Promise<ZipEntry[]> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--)
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a .zip file");
  const n = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  if (p === 0xffffffff) throw new Error("ZIP64 files aren't supported");
  const dec = new TextDecoder();
  const out: ZipEntry[] = [];
  for (let k = 0; k < n; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("damaged .zip (central directory)");
    const flags = v.getUint16(p + 8, true), method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true), csize = v.getUint32(p + 20, true), size = v.getUint32(p + 24, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true);
    const lho = v.getUint32(p + 42, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    if (name.endsWith("/")) continue;
    if (flags & 1) throw new Error(`${name}: encrypted entries aren't supported`);
    if (v.getUint32(lho, true) !== 0x04034b50) throw new Error(`${name}: damaged .zip`);
    const start = lho + 30 + v.getUint16(lho + 26, true) + v.getUint16(lho + 28, true);
    const raw = zip.subarray(start, start + csize);
    const data = method === 0 ? raw.slice() : method === 8 ? await inflate(raw) : null;
    if (!data) throw new Error(`${name}: compression method ${method} isn't supported`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name}: damaged (CRC)`);
    out.push({ name, data });
  }
  return out;
}
