import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { Shared } from "../App";
import { DEFAULT_SCALE, MAX_SCALE, MIN_SCALE, Screen } from "../components/Screen";
import { ColorPicker } from "../components/ColorPicker";
import { audioInputs, audioStart, audioStop, AudioRecording, Frame, H, readBytes, requestKey, saveBytes, setFps, setLive, W } from "../lib/link";
import { Palette } from "../lib/render";
import { gifBytes, mp4Bytes, pngBytes, stamp, wavPeak } from "../lib/export";

const MAX_REC_FRAMES = 30 * 60 * 20; // 20 min at 30 fps
const FPS_CHOICES = [5, 10, 15, 20, 25, 30];

type Busy = { label: string; progress: number } | null;
interface Take { frames: Frame[]; audio: AudioRecording | null }

export default function ScreenTab({ shared, setPalette, recHook }: {
  shared: Shared; setPalette: (p: Palette) => void; recHook: MutableRefObject<((f: Frame) => void) | null>;
}) {
  const { status, latest, frameTick, fps, palette, notify } = shared;
  const [recording, setRecording] = useState(false);
  const rec = useRef<Frame[]>([]);
  const [recCount, setRecCount] = useState(0);
  const [recStart, setRecStart] = useState(0);
  const [take, setTake] = useState<Take | null>(null);
  // "screenScale" (not the old "scale" key): 4x is the default again for everyone
  const [scale, setScale] = useState(() => {
    const v = Number(localStorage.getItem("screenScale"));
    return v >= MIN_SCALE && v <= MAX_SCALE ? v : DEFAULT_SCALE;
  });
  const outScale = Math.max(1, Math.round(scale));         // PNG / GIF / MP4: whole device pixels
  const [live, setLiveState] = useState(true);
  // the device streams on its own while the app is connected, at the rate asked for here
  const [rate, setRate] = useState(() => { const v = Number(localStorage.getItem("fps")); return FPS_CHOICES.includes(v) ? v : 15; });
  useEffect(() => { localStorage.setItem("fps", String(rate)); setFps(rate).catch(() => {}); }, [rate]);
  const [busy, setBusy] = useState<Busy>(null);
  const [withAudio, setWithAudio] = useState(() => localStorage.getItem("withAudio") !== "0");   // on by default
  const [inputs, setInputs] = useState<string[]>([]);
  const [input, setInput] = useState(() => localStorage.getItem("audioInput") || "");
  const [, setNow] = useState(0);

  useEffect(() => { localStorage.setItem("screenScale", String(scale)); }, [scale]);
  useEffect(() => { localStorage.setItem("withAudio", withAudio ? "1" : "0"); }, [withAudio]);
  useEffect(() => { localStorage.setItem("audioInput", input); }, [input]);
  useEffect(() => { audioInputs().then(setInputs).catch(() => setInputs([])); }, []);
  useEffect(() => {
    const iv = window.setInterval(() => { if (recording) { setRecCount(rec.current.length); setNow(Date.now()); } }, 250);
    return () => window.clearInterval(iv);
  }, [recording]);

  const toggleLive = async () => { const v = !live; setLiveState(v); await setLive(v); };

  const screenshot = async () => {
    const f = latest.current;
    if (!f) return;
    const path = await save({ defaultPath: `Ghost Screen ${stamp()}.png`, filters: [{ name: "PNG image", extensions: ["png"] }] });
    if (!path) return;
    try { await saveBytes(path, await pngBytes(f.px, palette, outScale)); notify(`Saved ${path}`); }
    catch (e) { notify(`Screenshot failed: ${e}`); }
  };

  const startRec = async () => {
    rec.current = [];
    if (withAudio) {
      try { await audioStart(input || null); }
      catch (e) { notify(`Audio: ${e}. Recording the screen only.`); }
    }
    if (latest.current) rec.current.push(latest.current);
    recHook.current = (f) => { if (rec.current.length < MAX_REC_FRAMES) rec.current.push(f); };
    setRecCount(rec.current.length);
    setRecStart(Date.now());
    setRecording(true);
    setTake(null);
    requestKey().catch(() => {});
  };
  const stopRec = async () => {
    recHook.current = null;
    setRecording(false);
    let audio: AudioRecording | null = null;
    try { audio = await audioStop(); } catch { /* not recording audio */ }
    if (withAudio && !audio) notify("No sound was recorded (the audio input didn't start): the MP4 will be silent.");
    else if (audio && audio.frames === 0)
      notify(`No sound arrived from ${audio.device}. On macOS, allow the microphone for Ghost Companion (or for your terminal with tauri dev) in System Settings > Privacy & Security > Microphone.`);
    setTake(rec.current.length ? { frames: rec.current, audio } : null);
  };

  const exportTake = async (kind: "gif" | "mp4") => {
    if (!take) return;
    const fpsOut = status.deviceFps || 30;
    const path = await save({
      defaultPath: `Ghost Screen ${stamp()}.${kind}`,
      filters: [{ name: kind === "gif" ? "GIF animation" : "MP4 video", extensions: [kind] }],
    });
    if (!path) return;
    setBusy({ label: kind === "gif" ? "Encoding GIF" : take.audio ? "Encoding MP4 with sound (ffmpeg.wasm)" : "Encoding MP4 (ffmpeg.wasm)", progress: 0 });
    try {
      const prog = (p: number) => setBusy((b) => (b ? { ...b, progress: p } : b));
      let bytes: Uint8Array;
      let silent = false;
      if (kind === "gif") bytes = await gifBytes(take.frames, palette, outScale, fpsOut, prog);
      else {
        const audio = take.audio ? { wav: await readBytes(take.audio.path), startHostMs: take.audio.startHostMs } : undefined;
        silent = !!audio && wavPeak(audio.wav) === 0;
        bytes = await mp4Bytes(take.frames, palette, outScale, fpsOut, prog, audio);
      }
      await saveBytes(path, bytes);
      notify(`Saved ${path} (${(bytes.length / 1024).toFixed(0)} KB)` + (kind === "mp4" && !take.audio ? ", no sound (Record sound was off)" : "") +
             (silent ? ". The sound track is silent: macOS gave the app no audio (System Settings > Privacy & Security > Microphone)." : ""));
    } catch (e) {
      notify(`${kind.toUpperCase()} export failed: ${e}`);
    } finally {
      setBusy(null);
    }
  };

  const openCapture = async () => {
    const existing = await WebviewWindow.getByLabel("capture");
    if (existing) { await existing.setFocus(); return; }
    const w = new WebviewWindow("capture", {
      url: "index.html?view=capture", title: "Ghost Companion Capture",
      width: Math.round(W * scale), height: Math.round(H * scale), decorations: false, resizable: true, shadow: false,
    });
    w.once("tauri://error", (e) => notify(`Capture window: ${JSON.stringify(e.payload)}`));
  };

  const recSecs = recording ? Math.floor((Date.now() - recStart) / 1000) : 0;
  const dur = take && take.frames.length > 1 ? (take.frames[take.frames.length - 1].tMs - take.frames[0].tMs) / 1000 : 0;

  return (
    <>
      <Screen frame={latest.current} frameTick={frameTick} palette={palette} scale={scale} onScale={setScale} fps={fps}
              state={status.state} recording={recording} />

      <div className="toolbar">
        <button className={live ? "on" : ""} onClick={toggleLive} title={live ? "Freeze the picture (the device stops sending frames)" : "Live picture again"}>
          {live ? "❚❚ Freeze" : "▶ Unfreeze"}
        </button>
        <button onClick={screenshot} disabled={!latest.current}>Screenshot</button>
        {!recording ? (
          <button className="rec" onClick={startRec} disabled={status.state !== "streaming"}>● Record</button>
        ) : (
          <button className="rec on" onClick={stopRec}>
            ■ Stop {String(Math.floor(recSecs / 60)).padStart(2, "0")}:{String(recSecs % 60).padStart(2, "0")} · {recCount} frames
          </button>
        )}
        <button onClick={openCapture} title="Borderless window with only the screen, for OBS / Discord window capture">Capture window</button>
        <label className="fps" title="Frames per second the device sends (more = smoother, a little more work for the device)">FPS
          <select value={rate} onChange={(e) => setRate(Number(e.target.value))}>
            {FPS_CHOICES.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        </label>
      </div>

      <div className="options">
        <label title="Record the SP-404MKII's USB audio (or another input) with the screen; MP4 gets the sound">
          <input type="checkbox" checked={withAudio} onChange={(e) => setWithAudio(e.target.checked)} disabled={recording} /> Record sound
        </label>
        {withAudio && (
          <select value={input} onChange={(e) => setInput(e.target.value)} disabled={recording}>
            <option value="">Input: auto (SP-404MKII)</option>
            {inputs.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        )}
      </div>

      {take && !recording && (
        <div className="take">
          <span>Take: {take.frames.length} frames, {dur.toFixed(1)} s{take.audio ? `, sound from ${take.audio.device}` : ""}</span>
          <button onClick={() => exportTake("gif")} disabled={!!busy}>Save GIF</button>
          <button onClick={() => exportTake("mp4")} disabled={!!busy}>Save MP4</button>
          <button className="ghost" onClick={() => setTake(null)} disabled={!!busy}>Discard</button>
        </div>
      )}
      {busy && (
        <div className="progress">
          <span>{busy.label}</span>
          <div className="bar"><div style={{ width: `${Math.round(busy.progress * 100)}%` }} /></div>
        </div>
      )}

      <div className="options">
        <span className="muted" title="Drag the screen's bottom-right corner to resize; double-click it for 4×">
          Exports at {outScale}× ({W * outScale}×{H * outScale})
        </span>
        {/* not <label>: a label forwards clicks on the picker's canvas to its first button */}
        <div className="opt">Pixels
          <ColorPicker label="Pixels" value={palette.on} onChange={(c) => setPalette({ ...palette, on: c })} />
        </div>
        <div className="opt">Background
          <ColorPicker label="Background" value={palette.off} onChange={(c) => setPalette({ ...palette, off: c })} />
        </div>
      </div>
    </>
  );
}
