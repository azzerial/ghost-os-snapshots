import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Frame, H, LinkState, W } from "../lib/link";
import { drawFrame, Palette } from "../lib/render";

export const DEFAULT_SCALE = 4;
export const MIN_SCALE = 1;
export const MAX_SCALE = 12;
const SNAP_PX = 10;                          // within this many px of a whole multiple: snap to it

interface Props {
  frame: Frame | null;
  frameTick: number;
  palette: Palette;
  scale: number;
  onScale: (s: number) => void;
  fps: number;
  state: LinkState;
  recording: boolean;
}

const NO_SIGNAL: Record<LinkState, string> = {
  disconnected: "NO DEVICE",
  connected: "NO GHOST OS",
  disabled: "STREAM OFF",
  enabled: "WAITING",
  streaming: "",
};

/** The device screen in an OLED-style bezel, with the fps counter. Drag the bottom-right
 *  corner to resize (it snaps to whole multiples, where every device pixel is the same size);
 *  double-click the corner to go back to 4x. */
export function Screen({ frame, frameTick, palette, scale, onScale, fps, state, recording }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    if (ref.current) drawFrame(ref.current, frame?.px ?? null, palette);
  }, [frameTick, frame, palette]);

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX, y0 = e.clientY, s0 = scale;
    setDragging(true);
    const move = (ev: PointerEvent) => {
      // the larger of the two drags decides; the aspect ratio stays 2:1
      const w = Math.max(W * s0 + (ev.clientX - x0), (H * s0 + (ev.clientY - y0)) * (W / H));
      let s = w / W;
      const whole = Math.round(s);
      if (Math.abs(w - whole * W) <= SNAP_PX) s = whole;
      onScale(Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(s * 100) / 100)));
    };
    const up = () => {
      setDragging(false);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const live = state === "streaming" && frame;
  const w = Math.round(W * scale), h = Math.round(H * scale);
  return (
    <div className="bezel" style={{ width: w + 28 }}>
      <div className="screen" style={{ width: w, height: h }}>
        <canvas ref={ref} width={W} height={H} style={{ width: w, height: h }} />
        {!live && <div className="nosignal">{NO_SIGNAL[state] || "WAITING"}</div>}
      </div>
      <div className="bezel-row">
        <span className={`fps ${live ? "on" : ""}`}>
          <b>{fps}</b> fps
        </span>
        {frame && <span className="frame-no">#{frame.no}</span>}
        {recording && <span className="rec-dot">REC</span>}
        <span className={`size ${dragging ? "on" : ""}`}>
          {Number.isInteger(scale) ? `${scale}×` : `${scale.toFixed(2)}×`} · {w}×{h}
        </span>
      </div>
      <div className="resize" title="Drag to resize · double-click: 4×" onPointerDown={startResize}
           onDoubleClick={() => onScale(DEFAULT_SCALE)} />
    </div>
  );
}
