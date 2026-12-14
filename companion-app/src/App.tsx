import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { listPorts, LinkStatus, PortInfo, setPort, STATE_TEXT, useLink, Frame } from "./lib/link";
import { loadPalette, Palette, storePalette } from "./lib/render";
import ScreenTab from "./tabs/ScreenTab";
import PluginsTab from "./tabs/PluginsTab";
import FilesTab from "./tabs/FilesTab";
import LogsTab from "./tabs/LogsTab";
import { useDeviceLog } from "./lib/logs";

// "Files" (the whole SD card) only while the device is in developer mode
const TABS = ["Screen", "Plugins", "Files", "Logs"] as const;
const DEV_TABS: readonly string[] = ["Files", "Logs"];   // developer mode on the device only
type Tab = (typeof TABS)[number];

export interface Shared {
  status: LinkStatus;
  latest: MutableRefObject<Frame | null>;
  frameTick: number;
  fps: number;
  palette: Palette;
  notify: (s: string) => void;
}

export default function App() {
  const recHook = useRef<((f: Frame) => void) | null>(null);
  const onFrame = useCallback((f: Frame) => recHook.current?.(f), []);
  const { status, fps, latest, frameTick } = useLink(onFrame);
  const log = useDeviceLog();                          // kept all session (developer mode streams it)
  const [tab, setTab] = useState<Tab>(() => {
    const t = localStorage.getItem("tab") as Tab;
    return TABS.includes(t) ? t : "Screen";
  });
  const [palette, setPaletteState] = useState<Palette>(loadPalette);
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [port, setPortState] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => { localStorage.setItem("tab", tab); }, [tab]);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const setPalette = (p: Palette) => { setPaletteState(p); storePalette(p); };
  const refreshPorts = () => listPorts().then(setPorts).catch(() => setPorts([]));
  useEffect(() => { refreshPorts(); }, []);
  const pickPort = async (name: string) => { setPortState(name); await setPort(name || null); };

  const st = STATE_TEXT[status.state];
  const shared: Shared = { status, latest, frameTick, fps, palette, notify: setNotice };

  return (
    <div className="app">
      <header>
        <div className="brand">
          Ghost Companion
          {status.fake && <span className="tag">FAKE DEVICE</span>}
        </div>
        <div className={`badge s-${status.state}`} title={status.message ?? st.hint}>
          <span className="dot" />
          {st.label}
        </div>
        {status.firmware && <span className="fw">{status.firmware}</span>}
        <div className="grow" />
        <select value={port} onChange={(e) => pickPort(e.target.value)} onFocus={refreshPorts} title="USB serial port">
          <option value="">Port: auto (SP-404MKII)</option>
          {ports.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}{p.isSp404 ? "  · SP-404MKII" : p.product ? `  · ${p.product}` : ""}
            </option>
          ))}
        </select>
      </header>
      <nav className="tabs">
        {TABS.filter((t) => !DEV_TABS.includes(t) || status.devAccess).map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>{t}</button>
        ))}
        {status.devAccess && <span className="dev-badge" title="Developer mode is on on the device: the computer can change files on its SD card">DEVELOPER MODE</span>}
      </nav>

      <main>
        {/* the Screen tab stays mounted: it owns recording */}
        <div style={{ display: tab === "Screen" ? "contents" : "none" }}>
          <ScreenTab shared={shared} setPalette={setPalette} recHook={recHook} />
        </div>
        {tab === "Plugins" && <PluginsTab shared={shared} />}
        {tab === "Files" && (status.devAccess ? <FilesTab shared={shared} />
          : <p className="hint">Developer mode is off on the device: Ghost menu &gt; Settings &gt; Companion app &gt; Developer mode.</p>)}
        {tab === "Logs" && (status.devAccess ? <LogsTab shared={shared} log={log} />
          : <p className="hint">Developer mode is off on the device: Ghost menu &gt; Settings &gt; Companion app &gt; Developer mode.</p>)}
      </main>

      <footer>
        <Stat k="Port" v={status.port ?? "—"} />
        <Stat k="Ghost" v={status.firmware ?? "—"} />
        <Stat k="Device fps" v={status.deviceFps ?? "—"} />
        <Stat k="Sent / dropped" v={`${status.sent} / ${status.dropped}`} />
        <Stat k="Link" v={`${(status.rxBytesPerS / 1024).toFixed(1)} KB/s`} />
        <Stat k="Bad / gaps" v={`${status.badPackets} / ${status.gaps}`} />
      </footer>

      {notice && <div className="notice" onClick={() => setNotice(null)}>{notice}</div>}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string | number }) {
  return (
    <div className="stat">
      <span>{k}</span>
      <b>{v}</b>
    </div>
  );
}
