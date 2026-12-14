// The link to the device, as the Rust side reports it (src-tauri/src/link.rs), and the device
// requests (src-tauri/src/lib.rs). snapshot-alpha-01: screen, plugins with their settings and files
// (changes need Developer mode on the device).
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const W = 128;
export const H = 64;
export const FRAME_BYTES = (W * H) / 8;

export type LinkState = "disconnected" | "connected" | "disabled" | "enabled" | "streaming";

export interface LinkStatus {
  state: LinkState;
  port: string | null;
  firmware: string | null;
  deviceFps: number | null;
  sent: number;
  dropped: number;
  rxBytesPerS: number;
  badPackets: number;
  gaps: number;
  message: string | null;
  fake: boolean;
  linkOn: boolean;
  devAccess: boolean;
  buildId: number | null;
  uptimeMs: number;
  eventsLost: number;
}

export interface FrameEvent {
  no: number;
  tMs: number;
  hostMs: number;
  changed: boolean;
  pixels: number[]; // 1024 bytes, 1 bpp, MSB = leftmost
}

export interface Frame {
  no: number;
  tMs: number; // device clock
  hostMs: number; // app clock (shared with audio)
  px: Uint8Array;
}

export interface PortInfo { name: string; vid: number | null; pid: number | null; product: string | null; isSp404: boolean }


export interface PluginInfo {
  index: number; state: number; overruns: number; jobs: number; version: number;
  cpuPm: number; callsPerS: number; calls: number; maxUs: number; maxPreUs: number; preempted: number;
  stateAddr: number; stateSize: number; storeSize: number; descAddr: number; name: string;
}
export interface PluginList { pageShown: boolean; pageOwner: number; pageTitle: string; plugins: PluginInfo[] }
export interface DirEntry { name: string; isDir: boolean; size: number | null }
export interface Card { ok: boolean; totalKb: number; freeKb: number }
export interface Progress { path: string; done: number; total: number; upload: boolean }
/** A declared plugin setting (kind 0 group header, 1 int, 2 bool, 3 enum, 4 q16: Q16.16 numbers) */
export interface Setting {
  index: number; kind: number; hasValue: boolean; hasDefault: boolean; decimals: number;
  value: number; min: number; max: number; step: number; default: number;
  id: string; name: string; unit: string; choices: string[];
}
export interface SettingValue { hasValue: boolean; value: number }
export interface ClearState { state: number; plugin: number; deleted: number; failed: number; restarting: boolean }
export const SET = { GROUP: 0, INT: 1, BOOL: 2, ENUM: 3, Q16: 4 } as const;
export interface AudioRecording { path: string; device: string; sampleRate: number; channels: number; startHostMs: number; frames: number }

export const PLUGIN_STATE = ["running", "starting", "stopped (slow)", "stopped", "not started", "safe mode"];

export const STATE_TEXT: Record<LinkState, { label: string; hint: string }> = {
  disconnected: { label: "Disconnected", hint: "No SP-404MKII USB serial port found. Plug the device in and turn it on." },
  connected: { label: "Connected", hint: "The USB port is open but Ghost OS doesn't answer (Ghost menu > Settings > Companion app > LINK)." },
  disabled: { label: "Disabled", hint: "The link is off on the device: Ghost menu > Settings > Companion app > Link." },
  enabled: { label: "Connected", hint: "Ghost OS answers. The screen streams on its own (press Unfreeze if frozen)." },
  streaming: { label: "Streaming", hint: "Frames are arriving." },
};

const EMPTY: LinkStatus = {
  state: "disconnected", port: null, firmware: null, deviceFps: null, sent: 0, dropped: 0, rxBytesPerS: 0,
  badPackets: 0, gaps: 0, message: null, fake: false, linkOn: false, devAccess: false, buildId: null, uptimeMs: 0, eventsLost: 0,
};

/** Link status + the latest frame (in a ref, so 30 fps doesn't re-render the whole app)
 *  + the receive rate measured here. onFrame runs for every decoded frame. */
export function useLink(onFrame?: (f: Frame) => void) {
  const [status, setStatus] = useState<LinkStatus>(EMPTY);
  const [fps, setFps] = useState(0);
  const latest = useRef<Frame | null>(null);
  const [frameTick, setFrameTick] = useState(0);
  const times = useRef<number[]>([]);
  const cb = useRef(onFrame);
  cb.current = onFrame;

  useEffect(() => {
    let alive = true;
    invoke<LinkStatus>("get_status").then((s) => alive && setStatus(s)).catch(() => {});
    const un1 = listen<LinkStatus>("link-status", (e) => setStatus(e.payload));
    const un2 = listen<FrameEvent>("frame", (e) => {
      const f: Frame = { no: e.payload.no, tMs: e.payload.tMs, hostMs: e.payload.hostMs, px: Uint8Array.from(e.payload.pixels) };
      latest.current = f;
      const now = performance.now();
      times.current.push(now);
      while (times.current.length && now - times.current[0] > 1000) times.current.shift();
      cb.current?.(f);
      setFrameTick((t) => t + 1);
    });
    const iv = window.setInterval(() => {
      const now = performance.now();
      while (times.current.length && now - times.current[0] > 1000) times.current.shift();
      setFps(times.current.length);
    }, 250);
    return () => {
      alive = false;
      un1.then((u) => u());
      un2.then((u) => u());
      window.clearInterval(iv);
    };
  }, []);

  return { status, fps, latest, frameTick };
}

/** Subscribes to one Tauri event for the life of the component. */
export function useEvent<T>(name: string, fn: (payload: T) => void) {
  const cb = useRef(fn);
  cb.current = fn;
  useEffect(() => {
    const un = listen<T>(name, (e) => cb.current(e.payload));
    return () => { un.then((u) => u()); };
  }, [name]);
}

// ---- commands
export const setLive = (live: boolean) => invoke("set_live", { live });
export const setFps = (fps: number) => invoke("set_fps", { fps });
export const requestKey = () => invoke("request_key");
export const listPorts = () => invoke<PortInfo[]>("list_ports");
export const setPort = (port: string | null) => invoke("set_port", { port });
export const hostTime = () => invoke<number>("host_time");
export const getPlugins = () => invoke<PluginList>("plugins");
export const fsCard = () => invoke<Card>("fs_card");
export const fsList = (path: string) => invoke<DirEntry[]>("fs_list", { path });
export const fsDownload = (devicePath: string, localPath: string) => invoke<number>("fs_download", { devicePath, localPath });
// developer mode on the device only (status.devAccess); refused otherwise
export const fsUpload = (localPath: string, devicePath: string) => invoke<number>("fs_upload", { localPath, devicePath });
export const fsDelete = (path: string) => invoke("fs_delete", { path });
export const fsMkdir = (path: string) => invoke("fs_mkdir", { path });
export const fsRename = (from: string, to: string) => invoke("fs_rename", { from, to });
export const pluginSettings = (plugin: number) => invoke<Setting[]>("plugin_settings", { plugin });
// developer mode on the device only
export const settingSet = (plugin: number, index: number, value: number) => invoke<SettingValue>("setting_set", { plugin, index, value });
export const settingReset = (plugin: number, index: number) => invoke<SettingValue>("setting_reset", { plugin, index });
export const pluginClear = (plugin: number) => invoke("plugin_clear", { plugin });
export const pluginClearState = () => invoke<ClearState>("plugin_clear_state");
export const pluginOpen = (plugin: number) => invoke("plugin_open", { plugin });
export const pluginRestart = (plugin: number) => invoke("plugin_restart", { plugin });
/** A whole file of the SD card as bytes. */
export const fsFetch = (devicePath: string) => invoke<ArrayBuffer>("fs_fetch", { devicePath }).then((b) => new Uint8Array(b));
/** Developer mode: bytes to a file of the SD card. */
export const fsPut = (devicePath: string, bytes: Uint8Array) =>
  invoke<number>("fs_put", bytes, { headers: { "x-path": encodeURIComponent(devicePath) } });
/** Files under a folder of this computer, relative, '/'-separated. */
export const localFiles = (dir: string) => invoke<string[]>("local_files", { dir });
export const audioInputs = () => invoke<string[]>("audio_inputs");
export const audioStart = (device: string | null) => invoke("audio_start", { device });
export const audioStop = () => invoke<AudioRecording>("audio_stop");
export const readBytes = (path: string) => invoke<ArrayBuffer>("read_bytes", { path }).then((b) => new Uint8Array(b));

/** Writes bytes to a file the user picked (raw IPC body, no JSON). */
export async function saveBytes(path: string, bytes: Uint8Array): Promise<string> {
  return invoke<string>("save_bytes", bytes, { headers: { "x-path": encodeURIComponent(path) } });
}

export const hex = (n: number, w = 8) => "0x" + (n >>> 0).toString(16).padStart(w, "0");
export const kb = (n: number) => (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";

/** File transfer progress ("file-progress" events) that ends with the transfer: events that
 *  arrive after it (they're emitted asynchronously) are ignored, so the bar doesn't stay. */
export function useProgress() {
  const [prog, setProg] = useState<Progress | null>(null);
  const active = useRef(0);
  useEvent<Progress>("file-progress", (p) => { if (active.current) setProg(p); });
  const track = async <T,>(f: () => Promise<T>): Promise<T> => {
    active.current++;
    try { return await f(); }
    finally { if (--active.current === 0) setProg(null); }
  };
  return { prog, track };
}
