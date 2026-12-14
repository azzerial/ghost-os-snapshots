// Developer mode: the device's log as it comes (Ghost OS and every plugin), with a filter.
// A plugin's own lines are also on the card (its log.txt: Plugins tab > the plugin > Log).
import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { Shared } from "../App";
import { saveBytes } from "../lib/link";
import type { LogLine } from "../lib/logs";

const time = (t: number) => new Date(t).toTimeString().slice(0, 8);

export default function LogsTab({ shared, log }: { shared: Shared; log: { lines: LogLine[]; version: number; clear: () => void } }) {
  const [filter, setFilter] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return f ? log.lines.filter((l) => l.text.toLowerCase().includes(f)) : log.lines.slice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log.version, filter]);
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [shown, follow]);

  const saveLog = async () => {
    const path = await save({ defaultPath: `Ghost log ${new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-")}.txt`,
                              filters: [{ name: "Text", extensions: ["txt"] }] });
    if (!path) return;
    const text = shown.map((l) => `${time(l.t)}  ${l.text}`).join("\n") + "\n";
    await saveBytes(path, new TextEncoder().encode(text));
    shared.notify(`Saved ${shown.length} lines to ${path}`);
  };

  return (
    <div className="logs">
      <div className="toolbar left">
        <input className="filter" placeholder="Filter (e.g. chords:)" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow</label>
        <span className="grow" />
        <span className="muted">{shown.length} / {log.lines.length} lines</span>
        <button onClick={saveLog} disabled={!shown.length}>Save…</button>
        <button onClick={log.clear} disabled={!log.lines.length}>Clear</button>
      </div>
      <div className="logbox" ref={box} onScroll={(e) => {
        const el = e.currentTarget;
        const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
        if (atEnd !== follow) setFollow(atEnd);
      }}>
        {shown.length ? shown.map((l) => (
          <div key={l.n} className={l.gap ? "gap" : ""}><span className="t">{time(l.t)}</span>{l.text}</div>
        )) : <p className="muted">No log lines yet. They come in while the app is connected, from the last 4 KB the device kept.</p>}
      </div>
    </div>
  );
}
