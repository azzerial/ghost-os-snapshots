// The device's log (Ghost OS and its plugins), as the link streams it in developer mode
// ("log" events: { from, text }; from = the position of text's first byte in the device's log,
// so lines the device dropped before sending show up as a gap). Kept for the whole session at the
// app's level, so the Logs tab has the history when it opens.
import { useRef, useState } from "react";
import { useEvent } from "./link";

export interface LogLine { n: number; text: string; t: number; gap?: boolean }
const MAX_LINES = 5000;

export function useDeviceLog() {
  const lines = useRef<LogLine[]>([]);
  const partial = useRef("");
  const next = useRef<number | null>(null);          // the device position expected next
  const count = useRef(0);
  const [version, setVersion] = useState(0);
  const pending = useRef(false);

  const bump = () => {                                // re-render at most every 200 ms
    if (pending.current) return;
    pending.current = true;
    setTimeout(() => { pending.current = false; setVersion((v) => v + 1); }, 200);
  };
  const push = (text: string, gap = false) => {
    lines.current.push({ n: ++count.current, text, t: Date.now(), gap });
    if (lines.current.length > MAX_LINES) lines.current.splice(0, lines.current.length - MAX_LINES);
  };

  useEvent<{ from: number; text: string }>("log", ({ from, text }) => {
    if (next.current !== null && from > next.current) {
      if (partial.current) { push(partial.current); partial.current = ""; }
      push(`… ${from - next.current} bytes of log lost (the device's log moved on)`, true);
    }
    if (next.current !== null && from < next.current) {   // the device restarted, or sent this again
      const skip = next.current - from;
      if (skip >= text.length) return;
      if (from + text.length > next.current && from !== 0) text = text.slice(skip);
    }
    next.current = from + text.length;
    const parts = (partial.current + text).split("\n");
    partial.current = parts.pop() ?? "";
    for (const l of parts) push(l);
    bump();
  });

  const clear = () => { lines.current = []; partial.current = ""; setVersion((v) => v + 1); };
  return { lines: lines.current, version, clear };
}
