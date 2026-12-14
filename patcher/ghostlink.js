// ghostlink.js: links Ghost OS and a choice of plugins into an SP-404MKII firmware, in the
// browser (or in Node). The groundwork of the plugin marketplace: Ghost OS and every plugin ship
// as precompiled objects (a "kit", written by sdk/src/tools/build_ghost.py --emit-kit), and the
// firmware for any set of plugins is linked here on the fly, with no compiler and no server.
//
// It does what build_ghost.py + ld.lld do with ghost-os/ghost.ld.in, and nothing else:
//   - reads ELF32 ARM relocatable objects (sections, symbols, SHT_REL relocations)
//   - the RAM closure (patch 057 / GFX05): audio and "fast" code, and everything it reaches,
//     linked at its RAM address and stored after .text (copied by Ghost OS at boot)
//   - --gc-sections from ghost_entry and the KEEP() inputs
//   - the layout of ghost.ld.in: .text (entry stubs first, code, rodata, the descriptor tables
//     with their __ghost_*_start / _end symbols), .ghost_ram, .bss
//   - lld's Thumb range thunks (movw/movt/bx ip, one per target, at the end of the caller's
//     input-section list), for the flash -> RAM calls
//   - relocations R_ARM_ABS32, R_ARM_THM_MOVW_ABS_NC, R_ARM_THM_MOVT_ABS, R_ARM_THM_CALL,
//     R_ARM_THM_JUMP24 (+ R_ARM_PREL31 in discarded unwind sections)
//   - the build id (CRC-32), the hooks into the stock firmware (kit.json "hooks"), checks
// The result is byte for byte what build_ghost.py writes for the same objects in the same
// order (sdk/patcher/test/check_link.mjs checks it against every plugin set).
//
// API (window.GhostLink in a page, module.exports in Node):
//   parseElf(bytes, name)                -> object
//   describePlugin(obj)                  -> { id, title, version, versionText, icon, blurb, help, provides, requires }
//   link(kit, objects, opts)             -> { payload, base, pad, patches, symbols, buildId, stats, warnings }
//   patchFirmware(kit, firmware, linked) -> Uint8Array (the patched SP404MKII_APP1.bin)
//   readPack(bytes)                      -> [{ name, bytes }] (kit/ghost-os.gpack)
//   sha256(bytes) -> hex,  crc32(bytes) -> uint32
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GhostLink = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  class LinkError extends Error {}
  const fail = (msg) => { throw new LinkError(msg); };
  const hex = (n, w = 8) => '0x' + (n >>> 0).toString(16).padStart(w, '0');
  const alignUp = (v, a) => (a > 1 ? Math.ceil(v / a) * a : v);

  // ------------------------------------------------------------------------------ ELF reader
  const SHT_SYMTAB = 2, SHT_RELA = 4, SHT_NOBITS = 8, SHT_REL = 9;
  const SHF_ALLOC = 0x2, SHF_EXEC = 0x4;
  const STB_LOCAL = 0, STB_GLOBAL = 1, STB_WEAK = 2;
  const STT_OBJECT = 1, STT_FUNC = 2, STT_SECTION = 3;
  const SHN_UNDEF = 0, SHN_LORESERVE = 0xff00, SHN_ABS = 0xfff1;
  const R = { ABS32: 2, THM_CALL: 10, PREL31: 42, THM_JUMP24: 30, THM_MOVW_ABS_NC: 47, THM_MOVT_ABS: 48 };

  function cstr(u8, off) {
    let e = off;
    while (e < u8.length && u8[e]) e++;
    let s = '';
    for (let i = off; i < e; i++) s += String.fromCharCode(u8[i]);
    try { return decodeURIComponent(escape(s)); } catch (_) { return s; }   // UTF-8 when it is
  }

  function parseElf(bytes, name) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8[0] !== 0x7f || u8[1] !== 0x45 || u8[2] !== 0x4c || u8[3] !== 0x46) fail(`${name}: not an ELF file`);
    if (u8[4] !== 1 || u8[5] !== 1) fail(`${name}: not ELF32 little-endian`);
    if (dv.getUint16(0x10, true) !== 1) fail(`${name}: not a relocatable object`);
    if (dv.getUint16(0x12, true) !== 40) fail(`${name}: not an ARM object`);
    const shoff = dv.getUint32(0x20, true), shentsize = dv.getUint16(0x2e, true);
    const shnum = dv.getUint16(0x30, true), shstrndx = dv.getUint16(0x32, true);
    const raw = [];
    for (let i = 0; i < shnum; i++) {
      const o = shoff + i * shentsize, f = (k) => dv.getUint32(o + 4 * k, true);
      raw.push({ nameOff: f(0), type: f(1), flags: f(2), addr: f(3), offset: f(4), size: f(5),
                 link: f(6), info: f(7), align: f(8), entsize: f(9) });
    }
    const strOf = (secIdx, off) => cstr(u8, raw[secIdx].offset + off);
    const obj = { name, stem: name.replace(/^.*\//, '').replace(/\.o$/, ''), sections: [], symbols: [], rels: new Map() };
    raw.forEach((h, i) => {
      obj.sections.push({
        index: i, name: i ? strOf(shstrndx, h.nameOff) : '', type: h.type, flags: h.flags,
        size: h.size, align: Math.max(1, h.align), obj,
        data: h.type === SHT_NOBITS ? null : u8.subarray(h.offset, h.offset + h.size),
      });
    });
    for (const h of raw) {
      if (h.type !== SHT_SYMTAB) continue;
      for (let k = 0; k < h.size / 16; k++) {
        const o = h.offset + k * 16;
        const info = u8[o + 12];
        obj.symbols.push({
          index: k, name: strOf(h.link, dv.getUint32(o, true)), value: dv.getUint32(o + 4, true),
          size: dv.getUint32(o + 8, true), bind: info >> 4, type: info & 15, shndx: dv.getUint16(o + 14, true), obj,
        });
      }
    }
    raw.forEach((h) => {
      if (h.type === SHT_RELA) fail(`${name}: RELA relocations are not supported`);
      if (h.type !== SHT_REL) return;
      const list = [];
      for (let k = 0; k < h.size / 8; k++) {
        const o = h.offset + k * 8, info = dv.getUint32(o + 4, true);
        list.push({ offset: dv.getUint32(o, true), sym: info >>> 8, type: info & 255 });
      }
      obj.rels.set(h.info, list);
    });
    return obj;
  }

  // --------------------------------------------------------------- reading descriptors in an object
  // A pointer field of a descriptor in an unlinked object: the relocation at that offset names the
  // target (symbol + implicit addend). Returns { sec, off } or null.
  function pointerAt(obj, sec, off) {
    const rel = (obj.rels.get(sec.index) || []).find((r) => r.offset === off && r.type === R.ABS32);
    if (!rel) return null;
    const s = obj.symbols[rel.sym];
    const add = new DataView(sec.data.buffer, sec.data.byteOffset).getInt32(off, true);
    if (s.shndx === SHN_UNDEF || s.shndx >= SHN_LORESERVE) return { undefinedName: s.name };
    return { sec: obj.sections[s.shndx], off: (s.type === STT_SECTION ? 0 : s.value) + add };
  }
  const u16 = (d, o) => d[o] | (d[o + 1] << 8);
  const u32 = (d, o) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

  // ghost_plugin_t (ghost/plugin.h): abi u16 @0, state_size @2, name @4, version @8, ..., icon @36,
  // store_size @42, help @44 (48 bytes). ghost_service_decl_t (ghost/service.h): abi @0, role @2,
  // major @3, minor @4, plugin @8, name @12, table @16 (20 bytes).
  function describePlugin(obj) {
    const sec = obj.sections.find((s) => s.name === '.ghost_plugins');
    if (!sec || sec.size < 48) fail(`${obj.name}: no GHOST_PLUGIN() in this object`);
    if (sec.size !== 48) fail(`${obj.name}: one plugin per object (found ${sec.size / 48})`);
    const d = sec.data;
    const str = (p) => (p && p.sec && p.sec.data ? cstr(p.sec.data, p.off) : '');
    const name = str(pointerAt(obj, sec, 4));
    const version = u32(d, 8);
    const ip = pointerAt(obj, sec, 36);
    const icon = [];
    if (ip && ip.sec && ip.sec.data) for (let r = 0; r < 16; r++) icon.push(u16(ip.sec.data, ip.off + 2 * r));
    const help = str(pointerAt(obj, sec, 44));
    const provides = [], requires = [];
    for (const s of obj.sections.filter((x) => x.name === '.ghost_services')) {
      for (let o = 0; o + 20 <= s.size; o += 20) {
        const role = s.data[o + 2], svc = { name: str(pointerAt(obj, s, o + 12)), major: s.data[o + 3], minor: u16(s.data, o + 4) };
        if (role === 1) provides.push(svc); else if (role === 2) requires.push(svc);
      }
    }
    // the plugin's first page title (ghost_page_t, ghost/page.h: title @12, 44 bytes): the name
    // Ghost OS shows for it
    let title = '';
    const pages = obj.sections.find((x) => x.name === '.ghost_pages');
    if (pages) {
      const first = obj.symbols.filter((y) => y.shndx === pages.index && y.type === STT_OBJECT && y.size === 44)
        .sort((x, y) => x.value - y.value)[0];
      if (first) title = str(pointerAt(obj, pages, first.value + 12));
    }
    return {
      id: name, title: title || name, version, versionText: `${(version >> 16) & 255}.${(version >> 8) & 255}.${version & 255}`,
      icon, help, blurb: help.split('\n')[0].trim(), stateBytes: u16(d, 2), provides, requires,
    };
  }

  // -------------------------------------------------------------------------------- the linker
  function matches(name, pat) {                       // linker-script globs: '*' only
    if (!pat.includes('*')) return name === pat;
    const re = new RegExp('^' + pat.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return re.test(name);
  }

  // ghost-os/ghost.ld.in, as data. An ISD = one input-section description: patterns + KEEP.
  const ENTRY_STUBS = ['.text.ghost_entry', '.text.ghost_tick_entry', '.text.ghost_midi_entry',
    '.text.ghost_flush_entry', '.text.ghost_flushend_entry', '.text.ghost_boot_draw', '.text.ghost_led_entry',
    '.text.ghost_idle_entry', '.text.ghost_cdc_entry', '.text.ghost_cable_*'];
  const TABLES = ['plugins', 'actions', 'pages', 'overlays', 'settings', 'services', 'filters', 'contribs',
    'clock', 'midi', 'midi_ev', 'engines'];
  const DISCARD = ['.ARM.exidx*', '.ARM.extab*', '.comment', '.ARM.attributes'];

  function script() {
    const text = [];
    for (const p of ENTRY_STUBS) text.push({ isd: [p], keep: true });
    text.push({ isd: ['.text', '.text.*'] });
    text.push({ isd: ['.rodata', '.rodata.*'] });
    for (const t of TABLES) {
      text.push({ align: 4 }, { sym: `__ghost_${t}_start` }, { isd: [`.ghost_${t}`], keep: true }, { sym: `__ghost_${t}_end` });
    }
    text.push({ align: 32 });
    return [
      { name: '.text', region: 'flash', items: text },
      { name: '.ghost_ram', region: 'ram', align: 32, items: [{ sym: '__ghost_ram_start' }, { isd: ['.ghost_ram.*'], keep: true }, { align: 32 }, { sym: '__ghost_ram_end' }], lmaRegion: 'flash' },
      { name: '.data', region: 'flash', items: [{ isd: ['.data', '.data.*'] }] },
      { name: '.bss', region: 'ram', align: 8, nobits: true, items: [{ sym: '__ghost_bss_start' }, { isd: ['.bss', '.bss.*', 'COMMON'] }, { sym: '__ghost_bss_end' }] },
    ];
  }

  // Thumb BL / B.W immediate (T4 / T1 32-bit encodings)
  function readBranch(d, o) {
    const hi = u16(d, o), lo = u16(d, o + 2);
    const s = (hi >> 10) & 1, j1 = (lo >> 13) & 1, j2 = (lo >> 11) & 1;
    const i1 = 1 - (j1 ^ s), i2 = 1 - (j2 ^ s);
    let imm = (s << 24) | (i1 << 23) | (i2 << 22) | ((hi & 0x3ff) << 12) | ((lo & 0x7ff) << 1);
    if (s) imm -= 1 << 25;
    return imm;
  }
  function writeBranch(d, o, val, isCall) {
    if (val < -(1 << 24) || val >= (1 << 24)) fail(`branch out of range (${val}) at ${o}`);
    const v = val & 0x1ffffff, s = (v >> 24) & 1, i1 = (v >> 23) & 1, i2 = (v >> 22) & 1;
    const j1 = (1 - i1) ^ s, j2 = (1 - i2) ^ s;
    const hi = 0xf000 | (s << 10) | ((v >> 12) & 0x3ff);
    let lo = (u16(d, o + 2) & 0xd000) | (j1 << 13) | (j2 << 11) | ((v >> 1) & 0x7ff);
    if (isCall) lo |= 0x1000;                                 // BL (Thumb target), never BLX
    d[o] = hi & 255; d[o + 1] = hi >> 8; d[o + 2] = lo & 255; d[o + 3] = lo >> 8;
  }
  function readMovImm(d, o) {
    const hi = u16(d, o), lo = u16(d, o + 2);
    const imm = ((hi & 0xf) << 12) | (((hi >> 10) & 1) << 11) | (((lo >> 12) & 7) << 8) | (lo & 0xff);
    return (imm << 16) >> 16;                                 // REL addend: sign-extended imm16
  }
  function writeMovImm(d, o, imm) {
    imm &= 0xffff;
    const hi = (u16(d, o) & 0xfbf0) | ((imm >> 12) & 0xf) | (((imm >> 11) & 1) << 10);
    const lo = (u16(d, o + 2) & 0x8f00) | (((imm >> 8) & 7) << 12) | (imm & 0xff);
    d[o] = hi & 255; d[o + 1] = hi >> 8; d[o + 2] = lo & 255; d[o + 3] = lo >> 8;
  }
  function movwMovtBxIp(target) {                             // build_ghost.py thumb_movw_movt_bx_ip
    const out = new Uint8Array(10);
    out.set([0x40, 0xf2, 0x00, 0x0c, 0xc0, 0xf2, 0x00, 0x0c, 0x60, 0x47]);
    writeMovImm(out, 0, target & 0xffff);
    writeMovImm(out, 4, target >>> 16);
    return out;
  }
  function audioSite(vec) {                                   // build_ghost.py audio_site
    const out = new Uint8Array(18);
    out.set([0x40, 0xf2, 0x00, 0x02, 0xc0, 0xf2, 0x00, 0x02, 0x12, 0x68, 0x28, 0x46, 0x69, 0x46, 0x02, 0xb1, 0x90, 0x47]);
    writeMovImm(out, 0, vec & 0xffff);
    writeMovImm(out, 4, vec >>> 16);
    return out;
  }

  /**
   * kit: kit.json; objects: parsed objects, Ghost OS first (kit.core order), then the plugins.
   * opts.firmwareSize: size of the stock image (default kit.firmware.size).
   */
  function link(kit, objects, opts = {}) {
    const warnings = [];
    const fwSize = opts.firmwareSize || kit.firmware.size;
    const pad = (4 - (fwSize % 4)) % 4;
    const base = kit.flash_base + fwSize + pad;
    const coreStems = new Set(kit.core.map((n) => n.replace(/^.*\//, '').replace(/\.o$/, '')));
    const plugins = objects.filter((o) => !coreStems.has(o.stem));

    // ---- symbols: strong over weak, first definition otherwise (lld)
    const globals = new Map();
    const firstDef = new Map();                           // build_ghost.py ram_closure(): first definition
    for (const o of objects) {
      for (const s of o.symbols) {
        if (s.bind === STB_LOCAL || s.shndx === SHN_UNDEF || !s.name) continue;
        if (!firstDef.has(s.name)) firstDef.set(s.name, s);
        const cur = globals.get(s.name);
        if (!cur) globals.set(s.name, s);
        else if (cur.bind === STB_WEAK && s.bind === STB_GLOBAL) globals.set(s.name, s);
        else if (cur.bind === STB_GLOBAL && s.bind === STB_GLOBAL)
          fail(`${s.name} is defined twice: in ${cur.obj.stem} and in ${s.obj.stem}`);
      }
    }
    const resolve = (o, symIdx) => {                      // -> defining symbol or null (undefined)
      const s = o.symbols[symIdx];
      if (s.shndx !== SHN_UNDEF) return s;
      return globals.get(s.name) || null;
    };
    const secOf = (s) => (s && s.shndx !== SHN_UNDEF && s.shndx < SHN_LORESERVE ? s.obj.sections[s.shndx] : null);

    // ---- RAM closure (build_ghost.py ram_closure): audio code, then fast code
    const ramSecs = new Set();
    const closure = (fast) => {
      const rootName = fast ? '.text.ghost_fast' : '.text.ghost_ram';
      const safe = new Set(fast ? kit.fast_safe : kit.audio_safe);
      const what = fast ? 'fast code (GHOST_FAST)' : 'audio code';
      const descSize = kit.audio_desc.size, fields = kit.audio_desc.fields;
      const why = new Map(), todo = [], seen = new Set(), errors = [];
      const fnName = (sec) => (sec.name.startsWith('.text.') ? sec.name.slice(6) : sec.name);
      const target = (o, idx) => {
        const s = o.symbols[idx];
        if (s.shndx === SHN_UNDEF) { const d = firstDef.get(s.name); return [d ? d.obj.sections[d.shndx] : null, s.name]; }
        if (s.shndx >= SHN_LORESERVE) return [null, s.name];
        return [o.sections[s.shndx], s.name || o.sections[s.shndx].name];
      };
      const chain = (sec) => {
        const out = [];
        while (sec && out.length < 10) {
          const w = why.get(sec);
          out.push(fnName(sec));
          if (typeof w === 'string') out.push(w);
          sec = w && typeof w === 'object' ? w : null;
        }
        return out.reverse().join(' -> ');
      };
      for (const o of objects) {
        for (const sec of o.sections) {
          if (sec.name === rootName || sec.name.startsWith(rootName + '.')) { todo.push(sec); why.set(sec, null); }
          if (sec.name === '.ghost_contribs' && !fast) {
            const descs = o.symbols.filter((s) => s.shndx === sec.index && s.type === STT_OBJECT);
            for (const r of o.rels.get(sec.index) || []) {
              for (const d of descs) {
                const f = fields[String(r.offset - d.value)];
                if (d.size === descSize && f) {
                  const [t] = target(o, r.sym);
                  if (t) { todo.push(t); if (!why.has(t)) why.set(t, `${f} of ${d.name.replace('ghost_contrib_', '').replace('_', '.')}`); }
                }
              }
            }
          }
        }
      }
      while (todo.length) {
        const sec = todo.pop();
        if (seen.has(sec)) continue;
        seen.add(sec);
        const o = sec.obj;
        if (coreStems.has(o.stem) && !safe.has(o.stem)) {
          errors.push(`${chain(sec)}: ${fnName(sec)} (ghost-os/${o.stem}.c) can't be called from ${what}`);
          continue;
        }
        for (const r of o.rels.get(sec.index) || []) {
          const [t, tn] = target(o, r.sym);
          if (!t) {
            if (tn && o.symbols[r.sym].shndx === SHN_UNDEF) errors.push(`${chain(sec)}: uses ${tn}, which nothing defines`);
            continue;
          }
          if (t.name.startsWith('.text') || t.name.startsWith('.rodata')) {
            if (!seen.has(t)) { if (!why.has(t)) why.set(t, sec); todo.push(t); }
          } else if (t.name.startsWith('.bss') || t.name.startsWith('.data') || t.name.startsWith('COMMON') || t.type === SHT_NOBITS) {
            continue;
          } else if (t.name === '.ghost_contribs') {
            continue;
          } else {
            errors.push(`${chain(sec)}: reads ${tn} (${t.name}), which only exists in flash`);
          }
        }
      }
      if (errors.length) fail(`${what} runs from RAM and can only use RAM-safe code and data:\n  ` + [...new Set(errors)].join('\n  '));
      for (const s of seen) ramSecs.add(s);
    };
    closure(false);
    closure(true);
    // the name ghost.ld.in sees: closure sections are renamed .ghost_ram<name> (build_ghost.py ram_objects)
    const nameOf = (sec) => (ramSecs.has(sec) ? '.ghost_ram' + sec.name : sec.name);

    // ---- assign input sections to the script, in script order (first match wins)
    const outs = script();
    const allIsds = [];
    for (const os of outs) for (const it of os.items) if (it.isd) { it.sections = []; allIsds.push(it); }
    const assigned = new Map();
    const isAlloc = (sec) => (sec.flags & SHF_ALLOC) !== 0;
    for (const isd of allIsds) {
      for (const o of objects) {
        for (const sec of o.sections) {
          if (!isAlloc(sec) || assigned.has(sec)) continue;
          if (isd.isd.some((p) => matches(nameOf(sec), p))) { isd.sections.push(sec); assigned.set(sec, isd); }
        }
      }
    }
    const discarded = (sec) => DISCARD.some((p) => matches(sec.name, p));

    // ---- --gc-sections
    const live = new Set();
    const work = [];
    const mark = (sec) => { if (sec && !live.has(sec) && !discarded(sec)) { live.add(sec); work.push(sec); } };
    const entry = globals.get('ghost_entry');
    if (!entry) fail('ghost_entry is not defined (no Ghost OS core in the objects?)');
    mark(secOf(entry));
    for (const isd of allIsds) if (isd.keep) isd.sections.forEach(mark);
    while (work.length) {
      const sec = work.pop();
      for (const r of sec.obj.rels.get(sec.index) || []) {
        const s = resolve(sec.obj, r.sym);
        if (s) mark(secOf(s));
      }
    }
    for (const isd of allIsds) isd.sections = isd.sections.filter((s) => live.has(s));
    for (const sec of live) {
      if (!assigned.has(sec) && isAlloc(sec) && sec.size) fail(`${sec.obj.stem}: section ${sec.name} has no place in the Ghost OS layout`);
    }
    for (const isd of outs[2].items) if (isd.isd && isd.sections.some((s) => s.size)) fail(`initialised writable data (.data) in ${isd.sections.find((s) => s.size).obj.stem}: use zero-initialised statics or plugin state`);

    // ---- thunks (lld): calls whose target is out of Thumb BL range go through a
    // movw/movt/bx ip stub at the end of the caller's input-section description
    const inRange = (src, dst) => { const d = dst - src; return d >= -(1 << 24) && d < (1 << 24); };
    const symVA = new Map();                         // defining symbol -> VA (filled by layout)
    const secVA = new Map();
    const scriptSyms = new Map();
    const thunks = new Map();                        // key -> thunk
    const isdThunks = new Map();                     // isd -> [thunk]
    const relThunk = new Map();                      // relocation -> thunk (per link: parsed objects are never modified)
    let outInfo = null;

    function layout() {
      const regions = { flash: { base, cur: base, end: kit.flash_base + fwSize + pad + kit.flash_size }, ram: { base: kit.ram_base, cur: kit.ram_base, end: kit.ram_base + kit.ram_size } };
      const info = [];
      for (const os of outs) {
        const isds = os.items.filter((it) => it.isd);
        let maxAlign = os.align || 1;
        for (const isd of isds) for (const s of isd.sections) maxAlign = Math.max(maxAlign, s.align);
        if (isds.some((i) => (isdThunks.get(i) || []).length)) maxAlign = Math.max(maxAlign, 4);
        const reg = regions[os.region];
        const start = alignUp(reg.cur, maxAlign);
        let dot = start;
        // lld 18 (LinkerScript::assignOffsets) aligns the start after choosing the regions, and
        // expandMemoryRegions() also moves the load region by that padding: .ghost_ram starts at
        // RAM_BASE rounded up to 32, and the same padding is added to the flash cursor before its
        // load address is rounded up. Kept for byte equality with ld.lld.
        if (os.lmaRegion) regions[os.lmaRegion].cur += start - reg.cur;
        for (const it of os.items) {
          if (it.align) dot = alignUp(dot, it.align);
          else if (it.sym) scriptSyms.set(it.sym, dot);
          else {
            for (const s of it.sections) { dot = alignUp(dot, s.align); secVA.set(s, dot); dot += s.size; }
            const th = isdThunks.get(it) || [];
            if (th.length) {
              dot = alignUp(dot, 4);
              for (const t of th) { dot = alignUp(dot, 2); t.va = dot; dot += 10; }
            }
          }
        }
        const size = dot - start;
        let lma = start;
        if (os.lmaRegion) { const l = regions[os.lmaRegion]; lma = alignUp(l.cur, maxAlign); l.cur = lma + (os.nobits ? 0 : size); }
        reg.cur = start + size;
        info.push({ name: os.name, start, size, lma, region: os.region, nobits: !!os.nobits });
      }
      for (const [k, v] of Object.entries(regions)) if (v.cur > v.end) fail(`the ${k === 'flash' ? 'firmware payload' : 'Ghost RAM'} is full: ${v.cur - v.base} B used of ${v.end - v.base} B`);
      const ram = info.find((i) => i.name === '.ghost_ram');
      scriptSyms.set('__ghost_ram_load', ram.lma);
      outInfo = info;
    }
    const vaOfSym = (s) => {
      if (!s) return 0;                                       // undefined weak
      if (s.shndx === SHN_ABS) return s.value >>> 0;
      const sec = secOf(s);
      if (!secVA.has(sec)) fail(`${s.name || sec.name} (${s.obj.stem}) was discarded but is used`);
      return (secVA.get(sec) + (s.type === STT_SECTION ? 0 : s.value)) >>> 0;
    };
    const resolveVA = (o, idx) => {
      const s = o.symbols[idx];
      if (s.shndx === SHN_UNDEF) {
        const d = globals.get(s.name);
        if (d) return { va: vaOfSym(d), def: d };
        if (scriptSyms.has(s.name)) return { va: scriptSyms.get(s.name), def: null, script: true };
        if (s.bind === STB_WEAK) return { va: 0, def: null, weak: true };
        fail(`undefined symbol ${s.name} (used by ${o.stem})`);
      }
      return { va: vaOfSym(s), def: s };
    };

    // pass 1: layout without thunks, create thunks, pass 2: final layout
    layout();
    for (const os of outs) {
      for (const it of os.items) {
        if (!it.isd) continue;
        for (const sec of it.sections) {
          if (!(sec.flags & SHF_EXEC)) continue;
          for (const r of sec.obj.rels.get(sec.index) || []) {
            if (r.type !== R.THM_CALL && r.type !== R.THM_JUMP24) continue;
            const t = resolveVA(sec.obj, r.sym);
            if (t.weak || !t.def) continue;
            const a = readBranch(sec.data, r.offset);
            const p = secVA.get(sec) + r.offset;
            if (inRange(p, t.va + a)) continue;
            const key = `${t.def.obj.name}#${t.def.shndx}#${t.def.type === STT_SECTION ? 0 : t.def.value}#${a + 4}`;
            let th = thunks.get(key);
            if (!th) {
              th = { key, def: t.def, addend: a + 4, name: t.def.name };
              thunks.set(key, th);
              if (!isdThunks.has(it)) isdThunks.set(it, []);
              isdThunks.get(it).push(th);
            }
            relThunk.set(r, th);
          }
        }
      }
    }
    layout();

    // ---- relocate
    const outBytes = new Map();
    for (const os of outs) for (const it of os.items) if (it.isd) for (const sec of it.sections) {
      if (!sec.data) continue;
      const d = new Uint8Array(sec.data);                       // a copy: the kit stays pristine
      const dv = new DataView(d.buffer);
      const P0 = secVA.get(sec);
      for (const r of sec.obj.rels.get(sec.index) || []) {
        const p = P0 + r.offset;
        switch (r.type) {
          case R.ABS32: {
            const t = resolveVA(sec.obj, r.sym);
            dv.setUint32(r.offset, (t.va + dv.getInt32(r.offset, true)) >>> 0, true);
            break;
          }
          case R.THM_MOVW_ABS_NC: case R.THM_MOVT_ABS: {
            const t = resolveVA(sec.obj, r.sym);
            const v = (t.va + readMovImm(d, r.offset)) >>> 0;
            writeMovImm(d, r.offset, r.type === R.THM_MOVT_ABS ? v >>> 16 : v & 0xffff);
            break;
          }
          case R.THM_CALL: case R.THM_JUMP24: {
            const a = readBranch(d, r.offset);
            const t = resolveVA(sec.obj, r.sym);
            let val;
            if (t.weak) val = (r.type === R.THM_CALL ? 5 : 4) + a;          // lld: the next instruction
            else if (relThunk.has(r)) val = ((relThunk.get(r).va | 1) + a) - p;
            else val = (t.va + a) - p;
            if (!t.weak && (val & 1) === 0) fail(`${sec.obj.stem}: branch to non-Thumb code (${sec.obj.symbols[r.sym].name})`);
            writeBranch(d, r.offset, val & ~1, r.type === R.THM_CALL);
            break;
          }
          case R.PREL31:
            fail(`${sec.obj.stem}: R_ARM_PREL31 in ${sec.name} (unwind tables are not linked)`);
            break;
          default:
            fail(`${sec.obj.stem}: unsupported relocation type ${r.type} in ${sec.name}`);
        }
      }
      outBytes.set(sec, d);
    }

    // ---- the payload: .text, then .ghost_ram at its load address
    const text = outInfo.find((i) => i.name === '.text'), ram = outInfo.find((i) => i.name === '.ghost_ram');
    const bss = outInfo.find((i) => i.name === '.bss');
    const payload = new Uint8Array(ram.lma + ram.size - base);
    // gaps inside executable output sections hold lld's ARM trap fill (0xd4d4), not zeros
    for (const info of [text, ram]) payload.fill(0xd4, info.lma - base, info.lma - base + info.size);
    for (const os of outs) for (const it of os.items) if (it.isd) for (const sec of it.sections) {
      if (!outBytes.has(sec)) continue;
      const info = outInfo.find((i) => i.name === os.name);
      if (info.nobits) continue;
      const at = secVA.get(sec) - info.start + info.lma - base;
      payload.set(outBytes.get(sec), at);
    }
    for (const [, list] of isdThunks) for (const t of list) {
      const dest = (vaOfSym(t.def) + t.addend) >>> 0;
      payload.set(movwMovtBxIp(dest), t.va - base);
    }

    // ---- symbols, checks, build id, hooks
    const symbols = {};
    for (const [n, s] of globals) if (secOf(s) && secVA.has(secOf(s))) symbols[n] = vaOfSym(s);
    for (const [n, v] of scriptSyms) symbols[n] = v;
    if (((symbols.ghost_entry & ~1) >>> 0) !== base) fail(`ghost_entry at ${hex(symbols.ghost_entry)}, expected ${hex(base)}`);
    if (ram.lma < text.start + text.size || ram.lma >= text.start + text.size + 64) fail('RAM code must follow .text in flash');
    const blk = (symbols.ghost_audio_block & ~1) >>> 0;
    if (!(blk >= ram.start && blk < ram.start + ram.size)) fail('ghost_audio_block must be in the RAM block');
    const bidOff = symbols.ghost_build_id - base;
    if (!(bidOff >= 0 && bidOff + 4 <= payload.length)) fail('ghost_build_id is not in the payload');
    const buildId = crc32(payload);
    new DataView(payload.buffer).setUint32(bidOff, buildId, true);

    const patches = kit.hooks.map((h) => {
      let w;
      if (h.kind === 'bytes') w = fromHex(h.write);
      else {
        if (!(h.symbol in symbols)) fail(`hook ${h.note}: ${h.symbol} is not linked`);
        const a = symbols[h.symbol] >>> 0;
        if (h.kind === 'jump') {
          w = movwMovtBxIp(((a & ~1) | 1) >>> 0);
          if (h.nop) { const x = new Uint8Array(12); x.set(w); x.set([0x00, 0xbf], 10); w = x; }
        } else if (h.kind === 'word_thumb') {
          w = new Uint8Array(4); new DataView(w.buffer).setUint32(0, ((a & ~1) | 1) >>> 0, true);
        } else if (h.kind === 'audio_site') w = audioSite(a);
        else fail(`unknown hook kind ${h.kind}`);
      }
      return h.expect_sha256                                   // the public kit: length + hash of the stock bytes
        ? { offset: h.offset, expectLen: h.expect_len, expectSha: h.expect_sha256, write: w, note: h.note }
        : { offset: h.offset, expect: fromHex(h.expect), write: w, note: h.note };
    });

    // services: every REQUIRE needs a PROVIDE of the same name and major (services.c resolves them at boot)
    const described = plugins.map((o) => { try { return describePlugin(o); } catch (_) { return null; } }).filter(Boolean);
    for (const p of described) for (const r of p.requires) {
      if (!described.some((q) => q.provides.some((s) => s.name === r.name && s.major === r.major && s.minor >= r.minor)))
        fail(`${p.id} needs the service ${r.name} ${r.major}.${r.minor}, which no linked plugin provides`);
    }

    return {
      base, pad, payload, patches, symbols, buildId,
      plugins: described.map((p) => p.id),
      stats: { flash: payload.length, ram: bss.start + bss.size - ram.start, ramStart: ram.start,
               bssStart: bss.start, bssEnd: bss.start + bss.size, thunks: thunks.size,
               ramCode: ram.size, sections: live.size },
      warnings,
      map: opts.map ? [...secVA].map(([sec, va]) => ({ file: sec.obj.stem, name: nameOf(sec), va, size: sec.size })).sort((x, y) => x.va - y.va) : null,
    };
  }

  // ---------------------------------------------------------------- object packs
  // A pack (kit/ghost-os.gpack, written by build_kit.py) is many objects in one file:
  //   "GPK1" u32 count, then per object: u16 name length, name (UTF-8), u32 size, bytes
  function readPack(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== 'GPK1') fail('not a Ghost object pack');
    const n = dv.getUint32(4, true), out = [];
    let o = 8;
    for (let i = 0; i < n; i++) {
      const nl = dv.getUint16(o, true); o += 2;
      const name = new TextDecoder().decode(u8.subarray(o, o + nl)); o += nl;
      const size = dv.getUint32(o, true); o += 4;
      out.push({ name, bytes: u8.subarray(o, o + size) }); o += size;
    }
    return out;
  }

  // ---------------------------------------------------------------- applying it to the firmware
  function patchFirmware(kit, firmware, linked) {
    const fw = firmware instanceof Uint8Array ? firmware : new Uint8Array(firmware);
    if (fw.length !== kit.firmware.size || sha256(fw) !== kit.firmware.sha256)
      fail(`this is not the official SP-404MKII firmware ${kit.firmware.version} (SP404MKII_APP1.bin)`);
    const out = new Uint8Array(fw.length + linked.pad + linked.payload.length);
    out.set(fw, 0);
    out.set(linked.payload, fw.length + linked.pad);
    for (const p of linked.patches) {                          // every expect first: all or nothing
      const differs = () => fail(`the firmware differs from ${kit.firmware.version} at ${hex(p.offset)} (${p.note}): nothing was changed`);
      if (p.expectSha) { if (sha256(out.subarray(p.offset, p.offset + p.expectLen)) !== p.expectSha) differs(); }
      else for (let i = 0; i < p.expect.length; i++) if (out[p.offset + i] !== p.expect[i]) differs();
    }
    for (const p of linked.patches) out.set(p.write, p.offset);
    return out;
  }

  // ------------------------------------------------------------------------------ helpers
  function fromHex(h) {
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(2 * i, 2), 16);
    return out;
  }

  let crcTable = null;
  function crc32(u8) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
    }
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // SHA-256 (FIPS 180-4), synchronous: works on file:// pages too, where crypto.subtle may not
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
    0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
    0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  function sha256(u8) {
    const n = u8.length, total = Math.ceil((n + 9) / 64) * 64;
    const m = new Uint8Array(total);
    m.set(u8); m[n] = 0x80;
    const bits = n * 8, dv = new DataView(m.buffer);
    dv.setUint32(total - 8, Math.floor(bits / 0x100000000), false);
    dv.setUint32(total - 4, bits >>> 0, false);
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const W = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + 4 * i, false);
      for (let i = 16; i < 64; i++) {
        const a = W[i - 15], b = W[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    return Array.from(H, (x) => x.toString(16).padStart(8, '0')).join('');
  }

  return { parseElf, describePlugin, readPack, link, patchFirmware, sha256, crc32, LinkError };
});
