// The Ghost OS patcher page (index.html): pick plugins, take the user's firmware file, link Ghost
// OS + the plugins with ghostlink.js and patch them into the file, all in the browser.
// The kit (kit/) is written by build_kit.py: kit.json, catalog.json, ghost-os.gpack.gz, plugins/*.o
(function () {
  'use strict';
  const G = window.GhostLink;
  const KIT = 'kit/';
  const $ = (id) => document.getElementById(id);
  const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : Math.round(n / 1024) + ' KB');

  let kit = null, catalog = [], firmware = null, url = null;
  let corePromise = null;                       // the Ghost OS objects, fetched once
  const objCache = new Map();                   // plugin file -> parsed object
  const chosen = new Set(JSON.parse(localStorage.getItem('ghost.plugins') || '[]'));

  // ---- 16x16 icons (bit 15 = leftmost pixel), drawn at 1 px per pixel, scaled by CSS
  function drawIcon(canvas, rows, on = '#f1f0ec') {
    const c = canvas.getContext('2d');
    c.clearRect(0, 0, 16, 16);
    c.fillStyle = on;
    rows.forEach((r, y) => { for (let x = 0; x < 16; x++) if (r & (0x8000 >> x)) c.fillRect(x, y, 1, 1); });
  }
  drawIcon($('logo'), [0x0000, 0x07e0, 0x1ff8, 0x3ffc, 0x3ffc, 0x799e, 0x799e, 0x7ffe, 0x7ffe, 0x7ffe,
    0x7ffe, 0x7ffe, 0x7ffe, 0x6db6, 0x4924, 0x0000]);   // a ghost

  // ---- what is needed: the chosen plugins and, transitively, the ones they need
  function closure(ids) {
    const out = new Set(ids), todo = [...ids];
    while (todo.length) {
      const id = todo.pop();
      const p = catalog.find((q) => q.id === id);
      for (const n of (p && p.needs) || []) if (!out.has(n)) { out.add(n); todo.push(n); }
    }
    return out;
  }
  const neededBy = (id) => catalog.filter((p) => chosen.has(p.id) && closure([p.id]).has(id) && p.id !== id);
  const linkSet = () => { const s = closure(chosen); return catalog.filter((p) => s.has(p.id)); };   // kit order

  function renderPlugins() {
    const box = $('plugins');
    box.textContent = '';
    const all = closure(chosen);
    for (const p of catalog) {
      const by = neededBy(p.id).filter((q) => q.id !== p.id);
      const locked = by.length > 0;
      const on = all.has(p.id);
      const card = document.createElement('label');
      card.className = 'plugin' + (on ? ' on' : '') + (locked ? ' locked' : '');
      card.innerHTML = '<input type="checkbox"><div class="icon"><canvas width="16" height="16"></canvas></div>' +
        '<div><div class="ptitle"><b></b><span></span></div><p class="blurb"></p></div><span class="check"></span>';
      const input = card.querySelector('input');
      input.checked = on;
      input.disabled = locked;
      card.querySelector('b').textContent = p.title;
      card.querySelector('.ptitle span').textContent = p.version;
      card.querySelector('.blurb').textContent = p.blurb;
      drawIcon(card.querySelector('canvas'), p.icon);
      const body = card.children[2];
      if (locked) {
        const t = document.createElement('span');
        t.className = 'tag';
        t.textContent = 'Included: ' + by.map((q) => q.title).join(', ') + (by.length > 1 ? ' need it' : ' needs it');
        body.append(t);
      } else if (p.needs.length) {
        const t = document.createElement('span');
        t.className = 'tag need';
        t.textContent = 'Brings ' + p.needs.map((n) => catalog.find((q) => q.id === n).title).join(', ');
        body.append(t);
      }
      input.addEventListener('change', () => {
        if (input.checked) chosen.add(p.id); else chosen.delete(p.id);
        changed();
      });
      box.append(card);
    }
    const set = linkSet();
    $('picked').textContent = set.length
      ? `${set.length} plugin${set.length > 1 ? 's' : ''}: ${set.map((p) => p.title).join(', ')}`
      : 'No plugins: Ghost OS alone.';
  }

  function changed() {
    // a plugin that was only there because another needed it goes when that one goes
    localStorage.setItem('ghost.plugins', JSON.stringify([...chosen]));
    clearBuild();
    renderPlugins();
    updateButton();
  }

  // ---- firmware file
  function fwSay(text, kind) { const s = $('fwStatus'); s.textContent = text; s.className = 'status' + (kind ? ' ' + kind : ''); }
  async function takeFile(file) {
    if (!file) return;
    firmware = null;
    clearBuild();
    const drop = $('drop');
    drop.classList.remove('good', 'bad');
    $('dropBig').textContent = file.name;
    $('dropSmall').textContent = kb(file.size) + ' · click to choose another file';
    const bad = (t) => { fwSay(t, 'bad'); drop.classList.add('bad'); updateButton(); };
    if (/\.zip$/i.test(file.name)) return bad('That is the zip from Roland. Unzip it first and choose the SP404MKII_APP1.bin inside.');
    if (/APP0/i.test(file.name)) return bad('This is SP404MKII_APP0.bin. Choose SP404MKII_APP1.bin, from the same folder.');
    fwSay('Checking the file…');
    const bytes = new Uint8Array(await file.arrayBuffer());
    await new Promise((r) => setTimeout(r, 10));
    const digest = G.sha256(bytes);
    if (bytes.length !== kit.firmware.size || digest !== kit.firmware.sha256) {
      return bad(`This isn't the official SP-404MKII firmware ${kit.firmware.version} (SP404MKII_APP1.bin). ` +
        `Your file: ${bytes.length.toLocaleString('en-US')} bytes, SHA-256 ${digest}.`);
    }
    firmware = bytes;
    drop.classList.add('good');
    fwSay(`Official firmware ${kit.firmware.version}: ready.`, 'ok');
    updateButton();
  }

  // ---- building
  function buildSay(text, kind) { const s = $('buildStatus'); s.textContent = text; s.className = 'status' + (kind ? ' ' + kind : ''); }
  function clearBuild() {
    if (url) URL.revokeObjectURL(url);
    url = null;
    $('download').hidden = true;
    $('result').textContent = '';
    buildSay('');
  }
  function updateButton() {
    $('build').disabled = !kit || !firmware;
    $('buildHint').textContent = !firmware ? 'Choose the firmware file first.' : '';
  }

  async function fetchBytes(path) {
    const r = await fetch(KIT + path, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`can't load ${KIT + path} (${r.status})`);
    return new Uint8Array(await r.arrayBuffer());
  }
  async function gunzip(bytes) {
    if (typeof DecompressionStream === 'undefined') throw new Error('this browser is too old (no DecompressionStream): use a current Chrome, Edge, Firefox or Safari');
    const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  function core() {
    if (!corePromise) {
      corePromise = fetchBytes(kit.core_pack).then(gunzip)
        .then((b) => G.readPack(b).map((e) => G.parseElf(e.bytes, e.name)));
      corePromise.catch(() => { corePromise = null; });
    }
    return corePromise;
  }
  async function pluginObj(p) {
    if (!objCache.has(p.file)) {
      const bytes = await fetchBytes(p.file);
      if (G.sha256(bytes) !== p.sha256) throw new Error(`${p.file} doesn't match the catalog (a stale cache?): reload the page`);
      objCache.set(p.file, G.parseElf(bytes, p.file));
    }
    return objCache.get(p.file);
  }

  async function build() {
    clearBuild();
    const btn = $('build');
    btn.disabled = true;
    btn.textContent = 'Building…';
    try {
      const set = linkSet();
      buildSay('Loading Ghost OS and ' + (set.length ? set.map((p) => p.title).join(', ') : 'no plugins') + '…');
      const objs = [...await core(), ...await Promise.all(set.map(pluginObj))];
      buildSay('Linking…');
      await new Promise((r) => setTimeout(r, 10));
      const t0 = performance.now();
      const linked = G.link(kit, objs);
      const image = G.patchFirmware(kit, firmware, linked);
      const ms = Math.round(performance.now() - t0);
      url = URL.createObjectURL(new Blob([image], { type: 'application/octet-stream' }));
      const dl = $('download');
      dl.href = url;
      dl.hidden = false;
      buildSay(`Done in ${ms} ms: Ghost OS ${kit.version}` + (set.length ? ' with ' + set.map((p) => `${p.title} ${p.version}`).join(', ') : ' without plugins') +
        `. Keep the name SP404MKII_APP1.bin. SHA-256 ${G.sha256(image)}.`, 'ok');
      const res = $('result');
      const meter = (label, used, total, note) => {
        const d = document.createElement('div');
        d.className = 'meter';
        d.innerHTML = '<dt></dt><dd></dd>' + (total ? '<div class="bar"><i></i></div>' : '');
        d.querySelector('dt').textContent = label;
        d.querySelector('dd').textContent = note || `${kb(used)} of ${kb(total)}`;
        if (total) d.querySelector('i').style.width = Math.min(100, (100 * used) / total).toFixed(1) + '%';
        res.append(d);
      };
      meter('Flash (Ghost OS + plugins)', linked.stats.flash, kit.flash_size);
      meter('Ghost RAM', linked.stats.ram, kit.ram_size);
      meter('Build id', 0, 0, '0x' + linked.buildId.toString(16).padStart(8, '0'));
    } catch (e) {
      buildSay((e instanceof G.LinkError ? "Couldn't link this set: " : "Couldn't build: ") + e.message, 'bad');
    } finally {
      btn.textContent = 'Build firmware';
      updateButton();
    }
  }

  // ---- start
  async function start() {
    try {
      const [k, c] = await Promise.all([fetch(KIT + 'kit.json', { cache: 'no-cache' }), fetch(KIT + 'catalog.json', { cache: 'no-cache' })]);
      if (!k.ok || !c.ok) throw new Error('missing kit files');
      kit = await k.json();
      catalog = (await c.json()).plugins;
    } catch (e) {
      $('plugins').innerHTML = '<p class="status bad"></p>';
      $('plugins').firstChild.textContent = location.protocol === 'file:'
        ? 'Open this page from a web server, not as a file: GitHub Pages, or `python3 -m http.server` in sdk/patcher.'
        : `The kit didn't load (${e.message}). Build it with sdk/patcher/build_kit.py.`;
      return;
    }
    for (const id of [...chosen]) if (!catalog.some((p) => p.id === id)) chosen.delete(id);
    if (!localStorage.getItem('ghost.plugins')) catalog.forEach((p) => chosen.add(p.id));   // first visit: everything
    const set = (k, v) => document.querySelectorAll(`[data-kit="${k}"]`).forEach((el) => { el.textContent = v; });
    set('release', kit.release || '—');
    set('version', kit.version);
    set('firmware', kit.firmware.version);
    set('firmware-version', `(version ${kit.firmware.version})`);
    set('firmware-version-short', kit.firmware.version);
    set('released', kit.released || '—');
    const sums = $('sums');
    for (const [label, value] of [['SHA-256 of the official SP404MKII_APP1.bin ' + kit.firmware.version, kit.firmware.sha256]]) {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = label; dd.textContent = value;
      sums.append(dt, dd);
    }
    renderPlugins();
    updateButton();
    core().catch(() => {});                                   // warm the cache while the user picks
  }

  $('all').addEventListener('click', () => { catalog.forEach((p) => chosen.add(p.id)); changed(); });
  $('none').addEventListener('click', () => { chosen.clear(); changed(); });
  const drop = $('drop'), input = $('file');
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); takeFile(e.dataTransfer.files[0]); });
  window.addEventListener('dragover', (e) => e.preventDefault());   // a file dropped beside the box doesn't replace the page
  window.addEventListener('drop', (e) => e.preventDefault());
  input.addEventListener('change', () => takeFile(input.files[0]));
  $('build').addEventListener('click', build);
  start();
})();
