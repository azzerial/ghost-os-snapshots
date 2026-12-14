// The borderless capture window: only the device screen, scaled to fit, for OBS / Discord
// "window capture". Drag anywhere to move, Esc closes, double-click restores the exact size.
import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { H, useLink, W } from "./lib/link";
import { drawFrame, loadPalette } from "./lib/render";

export default function CaptureView() {
  const { latest, frameTick } = useLink();
  const ref = useRef<HTMLCanvasElement>(null);
  const [palette, setPalette] = useState(loadPalette);
  const [hint, setHint] = useState(true);
  const hintTimer = useRef(0);
  const showHint = () => {                       // briefly: OBS captures this window too
    setHint(true);
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(false), 1500);
  };

  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === "palette-v2") setPalette(loadPalette()); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") getCurrentWindow().close(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener("keydown", onKey);
    hintTimer.current = window.setTimeout(() => setHint(false), 2500);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(hintTimer.current);
    };
  }, []);

  useEffect(() => {
    if (ref.current) drawFrame(ref.current, latest.current?.px ?? null, palette);
  }, [frameTick, palette, latest]);

  const exactSize = () => {
    const s = Number(localStorage.getItem("scale")) || 4;
    getCurrentWindow().setSize(new LogicalSize(W * s, H * s));
  };

  const bg = `rgb(${palette.off.join(",")})`;
  return (
    <div className="capture" style={{ background: bg }} data-tauri-drag-region
         onDoubleClick={exactSize} onMouseMove={showHint} onMouseLeave={() => setHint(false)}>
      <canvas ref={ref} width={W} height={H} data-tauri-drag-region />
      {hint && <div className="capture-hint" data-tauri-drag-region>drag to move · Esc closes · double-click: exact size</div>}
    </div>
  );
}
