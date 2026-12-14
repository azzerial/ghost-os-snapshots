// A colour picker drawn by the app: macOS's native <input type="color"> panel doesn't hand the
// picked colour back to the Tauri webview, so clicks there changed nothing.
// Saturation / value square, hue bar, hex field and a few swatches; drag or click anywhere.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { fromHex, RGB, toHex } from "../lib/render";

type HSV = [number, number, number];                    // h 0..360, s 0..1, v 0..1

function rgbToHsv([r, g, b]: RGB): HSV {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
  let h = 0;
  if (d) {
    if (max === R) h = 60 * (((G - B) / d) % 6);
    else if (max === G) h = 60 * ((B - R) / d + 2);
    else h = 60 * ((R - G) / d + 4);
  }
  return [(h + 360) % 360, max ? d / max : 0, max];
}
function hsvToRgb([h, s, v]: HSV): RGB {
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

const SWATCHES = ["#f0f4ff", "#ffb040", "#78ff96", "#7ad7ff", "#ff6b9a", "#c9a7ff", "#141418", "#000000",
                  "#0c0600", "#000a04", "#0b1a2e", "#ecebe2"];
const SV_W = 168, SV_H = 112, HUE_H = 12;

export function ColorPicker({ value, onChange, label }: { value: RGB; onChange: (c: RGB) => void; label: string }) {
  const [open, setOpen] = useState(false);
  const [hsv, setHsv] = useState<HSV>(() => rgbToHsv(value));
  const [hex, setHex] = useState(toHex(value));
  const box = useRef<HTMLDivElement>(null);
  const sv = useRef<HTMLCanvasElement>(null);
  const hue = useRef<HTMLCanvasElement>(null);

  // follow the value from outside (a preset was picked), without losing the hue of greys
  useEffect(() => {
    if (toHex(hsvToRgb(hsv)) !== toHex(value)) setHsv(rgbToHsv(value));
    setHex(toHex(value));
  }, [value[0], value[1], value[2]]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", away); window.removeEventListener("keydown", key); };
  }, [open]);

  // draw the square for the current hue, and the hue bar
  useEffect(() => {
    if (!open) return;
    const c = sv.current?.getContext("2d");
    if (c) {
      const [r, g, b] = hsvToRgb([hsv[0], 1, 1]);
      c.fillStyle = `rgb(${r},${g},${b})`;
      c.fillRect(0, 0, SV_W, SV_H);
      const wh = c.createLinearGradient(0, 0, SV_W, 0);
      wh.addColorStop(0, "#fff"); wh.addColorStop(1, "rgba(255,255,255,0)");
      c.fillStyle = wh; c.fillRect(0, 0, SV_W, SV_H);
      const bk = c.createLinearGradient(0, 0, 0, SV_H);
      bk.addColorStop(0, "rgba(0,0,0,0)"); bk.addColorStop(1, "#000");
      c.fillStyle = bk; c.fillRect(0, 0, SV_W, SV_H);
    }
    const h = hue.current?.getContext("2d");
    if (h) {
      const gr = h.createLinearGradient(0, 0, SV_W, 0);
      for (let i = 0; i <= 6; i++) { const [r, g, b] = hsvToRgb([i * 60 % 360, 1, 1]); gr.addColorStop(i / 6, `rgb(${r},${g},${b})`); }
      h.fillStyle = gr; h.fillRect(0, 0, SV_W, HUE_H);
    }
  }, [open, hsv[0]]);

  const apply = (next: HSV) => { setHsv(next); const c = hsvToRgb(next); setHex(toHex(c)); onChange(c); };
  const drag = (ref: RefObject<HTMLCanvasElement>, f: (x: number, y: number) => void) => (e: ReactPointerEvent) => {
    const el = ref.current;
    if (!el) return;
    el.setPointerCapture(e.pointerId);
    const at = (ev: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect();
      f(Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)));
    };
    at(e);
    const move = (ev: PointerEvent) => at(ev);
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  return (
    <div className="cpick" ref={box}>
      <button type="button" className="cpick-swatch" title={`${label}: ${toHex(value)}`} aria-label={label}
              style={{ background: toHex(value) }} onClick={() => setOpen(!open)} />
      {open && (
        <div className="cpick-pop" role="dialog" aria-label={label}>
          <div className="cpick-sv">
            <canvas ref={sv} width={SV_W} height={SV_H}
                    onPointerDown={drag(sv, (x, y) => apply([hsv[0], x, 1 - y]))} />
            <span className="cpick-dot" style={{ left: hsv[1] * SV_W, top: (1 - hsv[2]) * SV_H }} />
          </div>
          <div className="cpick-hue">
            <canvas ref={hue} width={SV_W} height={HUE_H}
                    onPointerDown={drag(hue, (x) => apply([Math.min(359.9, x * 360), hsv[1], hsv[2]]))} />
            <span className="cpick-tick" style={{ left: (hsv[0] / 360) * SV_W }} />
          </div>
          <div className="cpick-swatches">
            {SWATCHES.map((s) => (
              <button key={s} type="button" style={{ background: s }} title={s}
                      onClick={() => { const c = fromHex(s); setHsv(rgbToHsv(c)); setHex(s); onChange(c); }} />
            ))}
          </div>
          <input className="cpick-hex" value={hex} spellCheck={false} maxLength={7}
                 onChange={(e) => {
                   setHex(e.target.value);
                   if (/^#?[0-9a-f]{6}$/i.test(e.target.value.trim())) { const c = fromHex(e.target.value); setHsv(rgbToHsv(c)); onChange(c); }
                 }} />
        </div>
      )}
    </div>
  );
}
