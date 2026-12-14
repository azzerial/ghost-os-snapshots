// The plugins on the device: each plugin's settings, and its folder on the card
// (A:/GHOST/plugins/<name>: settings.bin, store*.bin, data/, log.txt = this boot's log lines,
// log-prev.txt = the boot before): browse, download, back up to a .zip.
// Developer mode on the device: change settings, Open the plugin on the device, Reboot it,
// Restore a backup (.zip or folder), delete files, Clear data.
// Transfers stall the device UI a little (card access on its UI task): avoid them while performing.
import { useEffect, useState } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import type { Shared } from "../App";
import {
  DirEntry, fsDelete, fsDownload, fsFetch, fsList, fsMkdir, fsPut, fsUpload, getPlugins, localFiles, pluginClear,
  pluginClearState, pluginOpen, pluginRestart, PLUGIN_STATE, PluginInfo, PluginList, readBytes, saveBytes, useProgress,
} from "../lib/link";
import { unzipBytes, zipBytes, ZipEntry } from "../lib/zip";
import PluginSettings from "../components/PluginSettings";

/* the device not answering (unplugged, or not Ghost OS): the status badge says so, no message here */
function quiet(e: unknown): string | null {
  const m = String(e);
  return /no answer from the device/i.test(m) ? null : m;
}

const ver = (v: number) => `${(v >> 16) & 255}.${(v >> 8) & 255}.${v & 255}`;
const join = (dir: string, name: string) => `${dir}/${name}`;
const size = (n: number | null) => (n === null ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const pluginDir = (p: PluginInfo) => `A:/GHOST/plugins/${p.name}`;
const stamp = () => { const d = new Date(), z = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}.${z(d.getMinutes())}`; };
const ascii = (s: string) => /^[\x20-\x7e]+$/.test(s);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// logs belong to the boot they come from: not backed up into a restore
const isLog = (rel: string) => rel === "log.txt" || rel === "log-prev.txt";

/** Every file under dir on the card: [{ device path, path relative to dir }]. */
async function walk(dir: string, rel = ""): Promise<{ path: string; rel: string }[]> {
  const out: { path: string; rel: string }[] = [];
  for (const e of await fsList(dir)) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDir) out.push(...await walk(join(dir, e.name), r));
    else out.push({ path: join(dir, e.name), rel: r });
  }
  return out;
}

interface Collected { entries: ZipEntry[]; bytes: number; skipped: string[] }
/** Every file of a plugin's folder, read from the card, as zip entries "<plugin>/<path>". */
async function collect(p: PluginInfo, onFile: (done: number, total: number) => void): Promise<Collected> {
  let files: { path: string; rel: string }[];
  try { files = await walk(pluginDir(p)); }
  catch (e) { if (/not found/i.test(String(e))) return { entries: [], bytes: 0, skipped: [] }; throw e; }
  const res: Collected = { entries: [], bytes: 0, skipped: [] };
  for (let i = 0; i < files.length; i++) {
    onFile(i, files.length);
    const f = files[i];
    if (!ascii(f.path)) { res.skipped.push(f.rel); continue; }   // the device's file calls take 8-bit paths
    const data = await fsFetch(f.path);
    res.entries.push({ name: `${p.name}/${f.rel}`, data });
    res.bytes += data.length;
  }
  onFile(files.length, files.length);
  return res;
}
const summary = (c: Collected) => `${plural(c.entries.length, "file")}, ${size(c.bytes)}` +
  (c.skipped.length ? ` (${c.skipped.length} skipped: names with accents can't be read over USB)` : "");

async function saveZip(defaultName: string, entries: ZipEntry[]): Promise<string | null> {
  const path = await save({ defaultPath: defaultName, filters: [{ name: "ZIP archive", extensions: ["zip"] }] });
  if (!path) return null;
  await saveBytes(path, await zipBytes(entries));
  return path;
}

/** The files of a backup that belong in plugin `name`'s folder, as paths relative to it:
 *  "<name>/..." entries (a backup of every plugin, or of this one), else a single top folder
 *  (renamed backup) stripped, else the paths as they are. */
function forPlugin<T extends { rel: string }>(name: string, files: T[]): T[] {
  const clean = files.filter((f) => !f.rel.split("/").some((c) => c.startsWith(".") || c === "__MACOSX"));
  const mine = clean.filter((f) => f.rel.startsWith(name + "/"));
  if (mine.length) return mine.map((f) => ({ ...f, rel: f.rel.slice(name.length + 1) }));
  const tops = new Set(clean.map((f) => (f.rel.includes("/") ? f.rel.split("/")[0] : "")));
  if (tops.size === 1 && !tops.has("") && !tops.has("data"))
    return clean.map((f) => ({ ...f, rel: f.rel.slice(f.rel.indexOf("/") + 1) }));
  return clean;
}

export default function PluginsTab({ shared }: { shared: Shared }) {
  const [list, setList] = useState<PluginList | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(() => localStorage.getItem("plugin"));

  useEffect(() => {
    const load = () => getPlugins().then((l) => { setList(l); setErr(null); }).catch((e) => setErr(quiet(e)));
    load();
    const iv = window.setInterval(load, 2000);
    return () => window.clearInterval(iv);
  }, []);
  useEffect(() => { if (sel) localStorage.setItem("plugin", sel); }, [sel]);

  const cur = list?.plugins.find((p) => p.name === sel) ?? null;
  const [allBusy, setAllBusy] = useState<string | null>(null);

  const backupAll = async () => {
    if (!list?.plugins.length) return;
    let entries: ZipEntry[] = [], bytes = 0, skipped = 0;
    try {
      for (const p of list.plugins) {
        const c = await collect(p, (d, t) => setAllBusy(`Reading ${p.name}: ${d} / ${t} files`));
        entries = entries.concat(c.entries); bytes += c.bytes; skipped += c.skipped.length;
      }
      setAllBusy("Writing the .zip");
      const path = await saveZip(`Ghost backup ${stamp()}.zip`, entries);
      if (path) shared.notify(`Backed up ${plural(list.plugins.length, "plugin")}: ${plural(entries.length, "file")}, ${size(bytes)} in ${path}` +
        (skipped ? ` (${skipped} skipped: names with accents)` : ""));
    } catch (e) {
      shared.notify(`Backup failed: ${e}`);
    } finally {
      setAllBusy(null);
    }
  };

  return (
    <div className="plugins">
      <div className="plist">
        <div className="toolbar left">
          <button onClick={backupAll} disabled={!list?.plugins.length || !!allBusy}
                  title="Every file of every plugin, in one .zip on this computer">Backup all plugins…</button>
        </div>
        {allBusy && <p className="muted">{allBusy}</p>}
        {err && !list && <p className="muted">{err}</p>}
        {list && (
          <p className="muted">On screen: {list.pageShown ? `${list.pageTitle} (${list.pageOwner >= 0 ? list.plugins.find((p) => p.index === list.pageOwner)?.name : "Ghost OS"})` : "a stock screen"}</p>
        )}
        {list?.plugins.map((p) => (
          <div key={p.index} className={`prow ${sel === p.name ? "sel" : ""}`} onClick={() => setSel(p.name)}>
            <span className={`pdot st${p.state}`} />
            <b>{p.name}</b>
            <span className="muted">{ver(p.version)}</span>
            {list.pageShown && list.pageOwner === p.index && <span className="tag small">ON SCREEN</span>}
          </div>
        ))}
      </div>
      <div className="pdetail">
        {cur ? <Detail key={cur.name} p={cur} notify={shared.notify} dev={shared.status.devAccess} /> : <p className="muted">Pick a plugin to see its settings and files.</p>}
      </div>
    </div>
  );
}

function Detail({ p, notify, dev }: { p: PluginInfo; notify: (s: string) => void; dev: boolean }) {
  const root = pluginDir(p);
  const [dir, setDir] = useState(root);
  const [items, setItems] = useState<DirEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const { prog, track } = useProgress();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [restoreMenu, setRestoreMenu] = useState(false);
  const [settingsKey, setSettingsKey] = useState(0);        // reload the settings after a restore / reboot

  const reload = async (d = dir) => {
    setErr(null);
    try { setItems(await fsList(d)); }
    catch (e) {
      setItems(null);
      // a plugin that never saved anything has no folder yet
      setErr(d === root && /not found/i.test(String(e)) ? "No files: this plugin hasn't saved or logged anything yet." : quiet(e));
    }
  };
  useEffect(() => { reload(dir); }, [dir]);

  /** runs a step with the busy flag, the progress bar and a message at the end */
  const run = async (f: () => Promise<string | null>, failLabel: string) => {
    setBusy(true);
    try { const msg = await track(f); if (msg) notify(msg); }
    catch (e) { notify(`${failLabel} failed: ${e}`); }
    finally { setBusy(false); setNote(null); reload(); }
  };

  const download = (e: DirEntry) => run(async () => {
    const local = await save({ defaultPath: e.name });
    if (!local) return null;
    await fsDownload(join(dir, e.name), local);
    return `Downloaded ${e.name}`;
  }, "Download");

  const del = async (e: DirEntry) => {
    const ok = await ask(`Delete ${e.name} from ${p.name}'s folder on the SD card? This can't be undone.${e.isDir ? " (Folders must be empty.)" : ""}`,
                         { title: "Delete", kind: "warning" });
    if (ok) run(async () => { await fsDelete(join(dir, e.name)); return `Deleted ${e.name}`; }, "Delete");
  };

  const backup = () => run(async () => {
    const c = await collect(p, (d, t) => setNote(`Reading: ${d} / ${t} files`));
    if (!c.entries.length) return `${p.name} has no files to back up.`;
    setNote("Writing the .zip");
    const path = await saveZip(`${p.name} backup ${stamp()}.zip`, c.entries);
    return path ? `Backed up ${p.name}: ${summary(c)} in ${path}` : null;
  }, "Backup");

  // ---- developer mode
  /** waits for the device's Clear data / Reboot of this plugin to finish */
  const waitDevice = async (what: "clear" | "restart") => {
    for (let k = 0; k < 600; k++) {                     // up to a minute
      await sleep(100);
      const st = await pluginClearState();
      if (what === "restart") { if (!st.restarting) return st; continue; }
      if (st.plugin === p.index && st.state !== 1) return st;
      setNote(`Clearing… ${st.deleted} deleted`);
    }
    throw new Error("the device didn't finish in time");
  };

  const openOnDevice = () => run(async () => { await pluginOpen(p.index); return null; }, "Open");

  const reboot = () => run(async () => {
    setNote("Rebooting…");
    await pluginRestart(p.index);
    await waitDevice("restart");
    setSettingsKey((k) => k + 1);
    return `${p.name} rebooted.`;
  }, "Reboot");

  const clear = async () => {
    const ok = await ask(`Clear all of ${p.name}'s data on the SD card: its settings, saved state, files and logs?\n\n` +
      `The plugin stops now. Reboot it here (or turn the SP-404MKII off and on) to start it fresh. Back it up first if you may want it back. This can't be undone.`,
      { title: "Clear data", kind: "warning" });
    if (!ok) return;
    run(async () => {
      setNote("Clearing…");
      await pluginClear(p.index);
      const st = await waitDevice("clear");
      setSettingsKey((k) => k + 1);
      if (dir !== root) setDir(root);
      return st.state === 3 ? `${p.name}: cleared, but ${st.failed} item(s) couldn't be deleted (names with accents?)`
                            : `${p.name}: data cleared (${st.deleted} item(s)). Reboot it to start fresh.`;
    }, "Clear data");
  };

  /** Restore backup: its folder is cleared, the backup's files go in, the plugin reboots with them */
  const restore = async (from: "zip" | "folder") => {
    setRestoreMenu(false);
    type F = { rel: string; data?: Uint8Array; local?: string };
    let files: F[];
    let source: string;
    try {
      if (from === "zip") {
        const f = await open({ title: `Restore ${p.name} from a .zip backup`, filters: [{ name: "ZIP archive", extensions: ["zip"] }] });
        if (typeof f !== "string") return;
        source = f;
        files = (await unzipBytes(await readBytes(f))).map((e) => ({ rel: e.name, data: e.data }));
      } else {
        const d = await open({ directory: true, title: `Restore ${p.name} from a backup folder` });
        if (typeof d !== "string") return;
        source = d;
        files = (await localFiles(d)).map((rel) => ({ rel, local: `${d}/${rel}` }));
      }
    } catch (e) { notify(`Can't read the backup: ${e}`); return; }
    const mine = forPlugin(p.name, files).filter((f) => !isLog(f.rel));
    const usable = mine.filter((f) => ascii(f.rel));
    const skipped = mine.length - usable.length;
    if (!usable.length) { notify(`No files for ${p.name} in ${source}.`); return; }
    const ok = await ask(`Replace ${p.name}'s data on the SD card with this backup (${plural(usable.length, "file")})?\n\n` +
      `Its current data is deleted first, then the plugin reboots with the backup. This can't be undone.` +
      (skipped ? `\n\n${skipped} file(s) with accents in their names can't be sent over USB and are skipped.` : ""),
      { title: "Restore backup", kind: "warning" });
    if (!ok) return;
    run(async () => {
      setNote("Clearing the current data…");
      await pluginClear(p.index);
      await waitDevice("clear");
      const made = new Set<string>();
      let bytes = 0;
      for (let i = 0; i < usable.length; i++) {
        const f = usable[i];
        setNote(`Restoring ${i + 1} / ${usable.length}: ${f.rel}`);
        const path = join(root, f.rel);
        const parent = path.slice(0, path.lastIndexOf("/"));
        if (!made.has(parent)) { await fsMkdir(parent).catch(() => {}); made.add(parent); }
        bytes += f.data ? await fsPut(path, f.data) : await fsUpload(f.local!, path);
      }
      setNote("Rebooting…");
      await pluginRestart(p.index);
      await waitDevice("restart");
      setSettingsKey((k) => k + 1);
      if (dir !== root) setDir(root);
      return `${p.name} restored from the backup (${plural(usable.length, "file")}, ${size(bytes)}) and rebooted.`;
    }, "Restore");
  };

  const rel = dir.slice(root.length).split("/").filter(Boolean);

  return (
    <>
      <h3>{p.name} <span className="muted">{ver(p.version)}</span></h3>
      <div className="kv">
        <span>State</span><b>{PLUGIN_STATE[p.state] ?? p.state}</b>
      </div>
      {dev && (
        <div className="toolbar left">
          <button onClick={openOnDevice} disabled={busy} title="Shows the plugin on the device: its page, or its entry in the Ghost menu">Open on device</button>
          <button onClick={reboot} disabled={busy}
                  title="Stops the plugin (and the plugins that need it) and starts it again, reading its settings and saved state from the card">Reboot</button>
        </div>
      )}

      <h4>Settings</h4>
      <PluginSettings key={settingsKey} plugin={p.index} dev={dev} notify={notify} />

      {dev && <PluginLog root={root} />}

      <h4>Files</h4>
      <div className="toolbar left">
        <button onClick={() => setDir(dir.slice(0, dir.lastIndexOf("/")))} disabled={dir === root || busy}>↑ Up</button>
        <span className="crumbs">
          <a onClick={() => setDir(root)}>{p.name}</a>
          {rel.map((c, i) => <span key={i}> / <a onClick={() => setDir([root, ...rel.slice(0, i + 1)].join("/"))}>{c}</a></span>)}
        </span>
        <span className="grow" />
        <button onClick={() => reload()} disabled={busy}>Refresh</button>
        <button onClick={backup} disabled={busy}
                title="Every file of this plugin (settings, saved state, files, logs) in a .zip on this computer">Backup files…</button>
        {dev && (
          <span className="menu-wrap">
            <button onClick={() => setRestoreMenu(!restoreMenu)} disabled={busy}
                    title="Replaces the plugin's data with a backup (.zip or folder) and reboots it">Restore backup…</button>
            {restoreMenu && (
              <span className="menu">
                <button className="small" onClick={() => restore("zip")}>From a .zip…</button>
                <button className="small" onClick={() => restore("folder")}>From a folder…</button>
              </span>
            )}
          </span>
        )}
        {dev && <button className="danger" onClick={clear} disabled={busy}
                        title="Stops the plugin and deletes its whole folder on the card (settings, saved state, files, logs)">Clear data…</button>}
      </div>
      {note && <p className="muted">{note}</p>}
      {err && <p className="muted">{err}</p>}
      {prog && (
        <div className="progress">
          <span>{prog.upload ? "Uploading" : "Downloading"} {prog.path.split("/").pop()}</span>
          <div className="bar"><div style={{ width: `${prog.total ? Math.round((100 * prog.done) / prog.total) : 0}%` }} /></div>
          <span className="mono">{size(prog.done)} / {size(prog.total)}</span>
        </div>
      )}
      {items && (
        <table className="ftable">
          <thead><tr><th>Name</th><th>Size</th><th /></tr></thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.name} onDoubleClick={() => (e.isDir ? setDir(join(dir, e.name)) : download(e))}>
                <td>{e.isDir ? "📁 " : ""}{e.name}</td>
                <td className="mono">{e.isDir ? "" : size(e.size)}</td>
                <td className="acts">
                  {e.isDir
                    ? <button className="small ghost" onClick={() => setDir(join(dir, e.name))} disabled={busy}>Open</button>
                    : <button className="small" onClick={() => download(e)} disabled={busy}>Download</button>}
                  {dev && <button className="small ghost" onClick={() => del(e)} disabled={busy}>Delete</button>}
                </td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={3} className="muted">Empty folder</td></tr>}
          </tbody>
        </table>
      )}
      <p className="muted">{dev ? "Developer mode is on: changes go straight to the SD card." :
        "Read only. To change things from here, turn on Developer mode on the device (Settings > Companion app)."} Only plain-ASCII names can be transferred.</p>
    </>
  );
}

/** Developer mode: the plugin's own log lines, from its log.txt on the card (this boot, read again
 *  every few seconds) or log-prev.txt (the boot before). */
function PluginLog({ root }: { root: string }) {
  const [which, setWhich] = useState<"log.txt" | "log-prev.txt">("log.txt");
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const box = useState<{ el: HTMLPreElement | null }>({ el: null })[0];
  const load = async () => {
    try {
      const b = await fsFetch(`${root}/${which}`);
      const lines = new TextDecoder().decode(b).split("\n");
      setText(lines.slice(-400).join("\n"));        // the last 400 lines
      setErr(null);
    } catch (e) {
      setText(null);
      setErr(/not found/i.test(String(e)) ? (which === "log.txt" ? "Nothing logged since power-on." : "No log from the boot before.") : quiet(e));
    }
  };
  useEffect(() => {
    load();
    if (which !== "log.txt") return;
    const iv = window.setInterval(load, 3000);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, which]);
  useEffect(() => { if (box.el) box.el.scrollTop = box.el.scrollHeight; }, [text, box]);
  return (
    <>
      <h4>Log</h4>
      <div className="toolbar left">
        <select value={which} onChange={(e) => setWhich(e.target.value as "log.txt" | "log-prev.txt")}>
          <option value="log.txt">This boot</option>
          <option value="log-prev.txt">Boot before</option>
        </select>
        <button className="small" onClick={load}>Refresh</button>
        <span className="muted">Only this plugin's lines. Everything: the Logs tab.</span>
      </div>
      {text !== null ? <pre className="plog" ref={(el) => { box.el = el; }}>{text || " "}</pre> : <p className="muted">{err ?? "Reading…"}</p>}
    </>
  );
}
