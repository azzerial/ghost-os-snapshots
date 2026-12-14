// The whole SD card over USB: browse, download, upload, new folder, rename, delete. Shown only
// while the device is in developer mode (Ghost menu > Settings > Companion app > Developer mode),
// which is also what lets the computer write. Transfers stall the device UI a little (card access on
// its UI task): avoid them while performing.
import { useEffect, useState } from "react";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import type { Shared } from "../App";
import { Card, DirEntry, fsCard, fsDelete, fsDownload, fsList, fsMkdir, fsRename, fsUpload, useProgress } from "../lib/link";

const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);
const parent = (p: string) => { const i = p.lastIndexOf("/"); return i <= 2 ? "A:/" : p.slice(0, i); };
const size = (n: number | null) => (n === null ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export default function FilesTab({ shared }: { shared: Shared }) {
  const { notify, status } = shared;
  const [dir, setDir] = useState(() => localStorage.getItem("fsDir") || "A:/");
  const [items, setItems] = useState<DirEntry[] | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ from: DirEntry | null; value: string } | null>(null);   // new folder / rename

  const { prog, track } = useProgress();
  const reload = async (d = dir) => {
    setErr(null);
    try { setItems(await fsList(d)); setCard(await fsCard()); }
    catch (e) { setErr(String(e)); setItems(null); }
  };
  useEffect(() => { localStorage.setItem("fsDir", dir); reload(dir); setSel(null); }, [dir]);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(true);
    try { await track(f); notify(label); } catch (e) { notify(`${label.split(" ")[0]} failed: ${e}`); }
    finally { setBusy(false); reload(); }
  };

  const download = async (e: DirEntry) => {
    const local = await save({ defaultPath: e.name });
    if (local) run(`Downloaded ${e.name}`, () => fsDownload(join(dir, e.name), local));
  };
  const upload = async () => {
    const files = await open({ multiple: true });
    const list = Array.isArray(files) ? files : files ? [files] : [];
    if (!list.length) return;
    run(`Uploaded ${list.length} file(s)`, async () => {
      for (const f of list) {
        const name = f.split(/[\\/]/).pop()!;
        await fsUpload(f, join(dir, name));
      }
    });
  };
  const mkdir = () => setNaming({ from: null, value: "" });
  const rename = (e: DirEntry) => setNaming({ from: e, value: e.name });
  const finishNaming = () => {
    if (!naming) return;
    const n = naming.value.trim();
    const from = naming.from;
    setNaming(null);
    if (!n) return;
    if (!from) run(`Created ${n}`, () => fsMkdir(join(dir, n)));
    else if (n !== from.name) run(`Renamed to ${n}`, () => fsRename(join(dir, from.name), join(dir, n)));
  };
  const del = async (e: DirEntry) => {
    const ok = await ask(`Delete ${join(dir, e.name)} from the SD card? This can't be undone.${e.isDir ? " (Folders must be empty.)" : ""}`,
                         { title: "Delete", kind: "warning" });
    if (ok) run(`Deleted ${e.name}`, () => fsDelete(join(dir, e.name)));
  };

  const crumbs = dir.replace(/^A:\//, "").split("/").filter(Boolean);
  const cur = items?.find((i) => i.name === sel) ?? null;

  return (
    <div className="files">
      <div className="toolbar left">
        <button onClick={() => setDir(parent(dir))} disabled={dir === "A:/" || busy}>↑ Up</button>
        <span className="crumbs">
          <a onClick={() => setDir("A:/")}>SD</a>
          {crumbs.map((c, i) => <span key={i}> / <a onClick={() => setDir("A:/" + crumbs.slice(0, i + 1).join("/"))}>{c}</a></span>)}
        </span>
        <span className="grow" />
        <button onClick={() => reload()} disabled={busy}>Refresh</button>
        <button onClick={upload} disabled={busy || !status.devAccess} title={status.devAccess ? "" : "needs Developer mode on the device"}>Upload…</button>
        <button onClick={mkdir} disabled={busy || !status.devAccess}>New folder</button>
      </div>
      {naming && (
        <div className="toolbar left">
          <span>{naming.from ? `Rename ${naming.from.name} to` : "New folder"}</span>
          <input autoFocus value={naming.value} onChange={(e) => setNaming({ ...naming, value: e.target.value })}
                 onKeyDown={(e) => { if (e.key === "Enter") finishNaming(); if (e.key === "Escape") setNaming(null); }} />
          <button onClick={finishNaming}>OK</button>
          <button className="ghost" onClick={() => setNaming(null)}>Cancel</button>
        </div>
      )}
      {card && <p className="muted">SD card: {(card.freeKb / 1024).toFixed(0)} MB free of {(card.totalKb / 1024).toFixed(0)} MB</p>}
      {err && <p className="warn-box">{err}</p>}
      {prog && (
        <div className="progress">
          <span>{prog.upload ? "Uploading" : "Downloading"} {prog.path.split("/").pop()}</span>
          <div className="bar"><div style={{ width: `${prog.total ? Math.round((100 * prog.done) / prog.total) : 0}%` }} /></div>
          <span className="mono">{size(prog.done)} / {size(prog.total)}</span>
        </div>
      )}
      <table className="ftable">
        <thead><tr><th>Name</th><th>Size</th><th /></tr></thead>
        <tbody>
          {items?.map((e) => (
            <tr key={e.name} className={sel === e.name ? "sel" : ""} onClick={() => setSel(e.name)}
                onDoubleClick={() => (e.isDir ? setDir(join(dir, e.name)) : download(e))}>
              <td>{e.isDir ? "📁 " : ""}{e.name}</td>
              <td className="mono">{e.isDir ? "" : size(e.size)}</td>
              <td className="acts">
                {!e.isDir && <button className="small" onClick={(ev) => { ev.stopPropagation(); download(e); }} disabled={busy}>Download</button>}
                <button className="small ghost" onClick={(ev) => { ev.stopPropagation(); rename(e); }} disabled={busy || !status.devAccess}>Rename</button>
                <button className="small ghost" onClick={(ev) => { ev.stopPropagation(); del(e); }} disabled={busy || !status.devAccess}>Delete</button>
              </td>
            </tr>
          ))}
          {items && !items.length && <tr><td colSpan={3} className="muted">Empty folder</td></tr>}
        </tbody>
      </table>
      {cur && <p className="muted">{join(dir, cur.name)}</p>}
      <p className="muted">Names with accents are listed, but only plain-ASCII names can be downloaded, renamed or deleted from here (the device's file calls take 8-bit paths).</p>
    </div>
  );
}
