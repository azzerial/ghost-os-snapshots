mod audio;
mod link;
mod protocol;

use protocol::Packet;
use serde::Serialize;
use std::io::{Read, Write};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Emitter, Manager, State};

type Shared = Arc<link::Shared>;
const T: Duration = Duration::from_secs(4);

/// Runs a blocking closure off the main thread.
async fn blocking<R: Send + 'static>(f: impl FnOnce() -> Result<R, String> + Send + 'static) -> Result<R, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

fn status_err(st: u8) -> String {
    protocol::status_text(st).to_string()
}

// ---------------------------------------------------------------- link
#[tauri::command]
fn get_status(shared: State<'_, Shared>) -> link::LinkStatus {
    shared.last.lock().unwrap().clone()
}

/// Live = ask the device for frames (START); paused = STOP.
#[tauri::command]
fn set_live(shared: State<'_, Shared>, live: bool) {
    shared.live.store(live, Ordering::Relaxed);
}

/// The screen rate (5..30 fps, steps of 5): sent with START.
#[tauri::command]
fn set_fps(shared: State<'_, Shared>, fps: u8) {
    shared.fps.store(fps.clamp(5, 30), Ordering::Relaxed);
}

#[tauri::command]
fn request_key(shared: State<'_, Shared>) {
    shared.key_req.store(true, Ordering::Relaxed);
}

#[tauri::command]
fn list_ports() -> Vec<link::PortInfo> {
    link::list_ports()
}

#[tauri::command]
fn set_port(shared: State<'_, Shared>, port: Option<String>) {
    *shared.port_override.lock().unwrap() = port;
    shared.reopen.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn host_time() -> f64 {
    link::host_ms()
}

// ---------------------------------------------------------------- device requests
#[tauri::command]
async fn plugins(shared: State<'_, Shared>) -> Result<protocol::PluginList, String> {
    let s = shared.inner().clone();
    blocking(move || match s.request(protocol::T_PLUGINS, vec![], T)? {
        Packet::Plugins { list, .. } => Ok(list),
        _ => Err("unexpected reply".into()),
    })
    .await
}

// ---------------------------------------------------------------- plugin settings, clear data
fn cfg_req(s: &link::Shared, op: u8, args: Vec<u8>) -> Result<Vec<u8>, String> {
    let mut p = vec![op];
    p.extend_from_slice(&args);
    match s.request(protocol::T_PLUGCFG, p, T)? {
        Packet::PlugCfg { status: 0, data, .. } => Ok(data),
        Packet::PlugCfg { status, .. } => Err(status_err(status)),
        _ => Err("unexpected reply (Ghost OS too old for plugin settings?)".into()),
    }
}

/// Every setting of a plugin, in order (group headers included).
#[tauri::command]
async fn plugin_settings(shared: State<'_, Shared>, plugin: u8) -> Result<Vec<protocol::Setting>, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let mut all: Vec<protocol::Setting> = Vec::new();
        loop {
            let d = cfg_req(&s, protocol::C_LIST, vec![plugin, all.len() as u8])?;
            let pg = protocol::parse_settings(&d).ok_or("bad settings reply")?;
            if pg.settings.is_empty() {
                break;
            }
            all.extend(pg.settings);
            if all.len() >= pg.total as usize {
                break;
            }
        }
        Ok(all)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingValue {
    has_value: bool,
    value: i32,
}

fn setting_value(d: &[u8]) -> Result<SettingValue, String> {
    if d.len() < 7 {
        return Err("short reply".into());
    }
    Ok(SettingValue { has_value: d[2] & 1 != 0, value: i32::from_le_bytes(d[3..7].try_into().unwrap()) })
}

/// Developer mode: sets a value (the device snaps it to the step and clamps it). Returns what it kept.
#[tauri::command]
async fn setting_set(shared: State<'_, Shared>, plugin: u8, index: u8, value: i32) -> Result<SettingValue, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let mut a = vec![plugin, index];
        a.extend_from_slice(&value.to_le_bytes());
        setting_value(&cfg_req(&s, protocol::C_SET, a)?)
    })
    .await
}

/// Developer mode: back to the default (or no value).
#[tauri::command]
async fn setting_reset(shared: State<'_, Shared>, plugin: u8, index: u8) -> Result<SettingValue, String> {
    let s = shared.inner().clone();
    blocking(move || setting_value(&cfg_req(&s, protocol::C_RESET, vec![plugin, index])?)).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClearState {
    /// 0 idle, 1 working, 2 done, 3 done but some entries couldn't be deleted
    state: u8,
    plugin: u8,
    deleted: u16,
    failed: u16,
    /// a Reboot plugin is under way
    restarting: bool,
}

/// Developer mode: Clear data. Stops the plugin and deletes its folder on the card (on the
/// device, a little at a time): follow with plugin_clear_state.
#[tauri::command]
async fn plugin_clear(shared: State<'_, Shared>, plugin: u8) -> Result<(), String> {
    let s = shared.inner().clone();
    blocking(move || cfg_req(&s, protocol::C_CLEAR, vec![plugin]).map(|_| ())).await
}

#[tauri::command]
async fn plugin_clear_state(shared: State<'_, Shared>) -> Result<ClearState, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let d = cfg_req(&s, protocol::C_STATE, vec![])?;
        if d.len() < 6 {
            return Err("short reply".into());
        }
        Ok(ClearState {
            state: d[0],
            plugin: d[1],
            deleted: u16::from_le_bytes([d[2], d[3]]),
            failed: u16::from_le_bytes([d[4], d[5]]),
            restarting: d.get(6).copied().unwrap_or(0) != 0,
        })
    })
    .await
}

/// Developer mode: show the plugin on the device (its page, or its entry in the Ghost menu).
#[tauri::command]
async fn plugin_open(shared: State<'_, Shared>, plugin: u8) -> Result<(), String> {
    let s = shared.inner().clone();
    blocking(move || cfg_req(&s, protocol::C_OPEN, vec![plugin]).map(|_| ())).await
}

/// Developer mode: reboot the plugin (and the plugins that require it): stopped, then started
/// again with its settings and saved state read from the card. Follow with plugin_clear_state.
#[tauri::command]
async fn plugin_restart(shared: State<'_, Shared>, plugin: u8) -> Result<(), String> {
    let s = shared.inner().clone();
    blocking(move || cfg_req(&s, protocol::C_RESTART, vec![plugin]).map(|_| ())).await
}

// ---------------------------------------------------------------- files on the SD card
fn file_req(s: &link::Shared, op: u8, args: Vec<u8>) -> Result<Vec<u8>, String> {
    let mut p = vec![op];
    p.extend_from_slice(&args);
    match s.request(protocol::T_FILE, p, Duration::from_secs(10))? {
        Packet::File { status: 0, data, .. } => Ok(data),
        Packet::File { status, .. } => Err(status_err(status)),
        _ => Err("unexpected reply".into()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirEntry {
    name: String,
    is_dir: bool,
    size: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    ok: bool,
    total_kb: u32,
    free_kb: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    path: String,
    done: u64,
    total: u64,
    upload: bool,
}

#[tauri::command]
async fn fs_card(shared: State<'_, Shared>) -> Result<Card, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let d = file_req(&s, protocol::F_CARD, vec![])?;
        if d.len() < 9 {
            return Err("short reply".into());
        }
        Ok(Card { ok: d[0] != 0, total_kb: u32::from_le_bytes(d[1..5].try_into().unwrap()), free_kb: u32::from_le_bytes(d[5..9].try_into().unwrap()) })
    })
    .await
}

#[tauri::command]
async fn fs_list(shared: State<'_, Shared>, path: String) -> Result<Vec<DirEntry>, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let mut out = vec![];
        let mut start: u16 = 0;
        loop {
            let mut a = start.to_le_bytes().to_vec();
            a.extend_from_slice(&protocol::path_field(&path));
            let d = file_req(&s, protocol::F_LIST, a)?;
            if d.len() < 5 {
                return Err("short reply".into());
            }
            let n = u16::from_le_bytes([d[2], d[3]]);
            let more = d[4] != 0;
            let mut o = 5;
            for _ in 0..n {
                if o + 6 > d.len() {
                    break;
                }
                let size = u32::from_le_bytes(d[o + 1..o + 5].try_into().unwrap());
                let nl = d[o + 5] as usize;
                let name = String::from_utf8_lossy(&d[o + 6..(o + 6 + nl).min(d.len())]).into_owned();
                out.push(DirEntry { name, is_dir: d[o] != 0, size: if size == u32::MAX { None } else { Some(size) } });
                o += 6 + nl;
            }
            if !more || n == 0 {
                break;
            }
            start += n;
        }
        out.sort_by_key(|e| (!e.is_dir, e.name.to_lowercase()));
        Ok(out)
    })
    .await
}

/// Copies a file from the SD card to the computer (creating its folder: backups keep the plugin's
/// folder tree). Emits "file-progress".
#[tauri::command]
async fn fs_download(app: tauri::AppHandle, shared: State<'_, Shared>, device_path: String, local_path: String) -> Result<u64, String> {
    let s = shared.inner().clone();
    blocking(move || {
        if let Some(dir) = std::path::Path::new(&local_path).parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {}", dir.display(), e))?;
        }
        let mut f = std::fs::File::create(&local_path).map_err(|e| format!("{}: {}", local_path, e))?;
        download_to(&app, &s, &device_path, &mut f)
    })
    .await
}

/// Reads a whole file of the SD card into `out`, 1000 bytes per request. Emits "file-progress".
fn download_to(app: &tauri::AppHandle, s: &link::Shared, device_path: &str, out: &mut dyn Write) -> Result<u64, String> {
    let mut off: u32 = 0;
    let mut total: u64;
    loop {
        let mut a = off.to_le_bytes().to_vec();
        a.extend_from_slice(&1000u16.to_le_bytes());
        a.extend_from_slice(&protocol::path_field(device_path));
        let d = file_req(s, protocol::F_READ, a)?;
        if d.len() < 8 {
            return Err("short reply".into());
        }
        total = u32::from_le_bytes(d[4..8].try_into().unwrap()) as u64;
        let data = &d[8..];
        out.write_all(data).map_err(|e| e.to_string())?;
        off += data.len() as u32;
        let _ = app.emit("file-progress", Progress { path: device_path.to_string(), done: off as u64, total, upload: false });
        if data.is_empty() || off as u64 >= total {
            break;
        }
    }
    Ok(total)
}

/// A whole file of the SD card as raw bytes (plugin backups go into a .zip on this side).
#[tauri::command]
async fn fs_fetch(app: tauri::AppHandle, shared: State<'_, Shared>, device_path: String) -> Result<tauri::ipc::Response, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let mut v: Vec<u8> = Vec::new();
        download_to(&app, &s, &device_path, &mut v)?;
        Ok(tauri::ipc::Response::new(v))
    })
    .await
}

// Writes (developer mode on the device, Settings > Companion app; refused otherwise)
/// Copies a file from the computer to the SD card (replaces it). Developer mode only. Emits "file-progress".
#[tauri::command]
async fn fs_upload(app: tauri::AppHandle, shared: State<'_, Shared>, local_path: String, device_path: String) -> Result<u64, String> {
    let s = shared.inner().clone();
    blocking(move || {
        let mut f = std::fs::File::open(&local_path).map_err(|e| e.to_string())?;
        let total = f.metadata().map_err(|e| e.to_string())?.len();
        upload_from(&app, &s, &device_path, &mut f, total)
    })
    .await
}

/// Writes `input` to a file of the SD card (replaces it), in request-sized pieces. Emits "file-progress".
fn upload_from(app: &tauri::AppHandle, s: &link::Shared, device_path: &str, input: &mut dyn Read, total: u64) -> Result<u64, String> {
    let pf = protocol::path_field(device_path);
    let room = protocol::PAYLOAD_MAX - 1 - 1 - 4 - pf.len() - 8;
    let mut buf = vec![0u8; room];
    let mut off: u32 = 0;
    let mut first = true;
    loop {
        let n = input.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 && !first {
            break;
        }
        let mut a = vec![if first { 1 } else { 0 }];
        a.extend_from_slice(&off.to_le_bytes());
        a.extend_from_slice(&pf);
        a.extend_from_slice(&buf[..n]);
        if let Err(e) = file_req(s, protocol::F_WRITE, a) {
            let _ = file_req(s, protocol::F_CLOSE, vec![]);
            return Err(e);
        }
        first = false;
        off += n as u32;
        let _ = app.emit("file-progress", Progress { path: device_path.to_string(), done: off as u64, total, upload: true });
        if n == 0 {
            break;
        }
    }
    file_req(s, protocol::F_CLOSE, vec![])?;
    Ok(total)
}

/// Developer mode: raw bytes (the request body) to a file of the SD card; its path in the
/// x-path header (percent-encoded). Used to restore a plugin from a .zip backup.
#[tauri::command]
async fn fs_put(app: tauri::AppHandle, shared: State<'_, Shared>, request: tauri::ipc::Request<'_>) -> Result<u64, String> {
    let path = request.headers().get("x-path").and_then(|v| v.to_str().ok()).map(percent_decode).ok_or("missing x-path header")?;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let data = data.clone();
    let s = shared.inner().clone();
    blocking(move || {
        let total = data.len() as u64;
        upload_from(&app, &s, &path, &mut &data[..], total)
    })
    .await
}

/// Every file under a folder of this computer, as paths relative to it ('/'-separated, hidden
/// files skipped): restoring a plugin from a backup folder.
#[tauri::command]
fn local_files(dir: String) -> Result<Vec<String>, String> {
    fn walk(base: &std::path::Path, rel: &str, out: &mut Vec<String>) -> Result<(), String> {
        let here = if rel.is_empty() { base.to_path_buf() } else { base.join(rel) };
        let mut names: Vec<_> = std::fs::read_dir(&here).map_err(|e| format!("{}: {}", here.display(), e))?
            .filter_map(|e| e.ok()).collect();
        names.sort_by_key(|e| e.file_name());
        for e in names {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let r = if rel.is_empty() { name.clone() } else { format!("{}/{}", rel, name) };
            let ft = e.file_type().map_err(|e| e.to_string())?;
            if ft.is_dir() {
                walk(base, &r, out)?;
            } else if ft.is_file() {
                out.push(r);
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(std::path::Path::new(&dir), "", &mut out)?;
    Ok(out)
}

#[tauri::command]
async fn fs_delete(shared: State<'_, Shared>, path: String) -> Result<(), String> {
    let s = shared.inner().clone();
    blocking(move || file_req(&s, protocol::F_DELETE, protocol::path_field(&path)).map(|_| ())).await
}

#[tauri::command]
async fn fs_mkdir(shared: State<'_, Shared>, path: String) -> Result<(), String> {
    let s = shared.inner().clone();
    blocking(move || file_req(&s, protocol::F_MKDIR, protocol::path_field(&path)).map(|_| ())).await
}

#[tauri::command]
async fn fs_rename(shared: State<'_, Shared>, from: String, to: String) -> Result<(), String> {
    let s = shared.inner().clone();
    blocking(move || {
        let mut a = protocol::path_field(&from);
        a.extend_from_slice(&protocol::path_field(&to));
        file_req(&s, protocol::F_RENAME, a).map(|_| ())
    })
    .await
}

// ---------------------------------------------------------------- audio
#[tauri::command]
fn audio_inputs() -> Vec<String> {
    audio::inputs()
}

#[tauri::command]
fn audio_start(app: tauri::AppHandle, state: State<'_, audio::AudioState>, device: Option<String>) -> Result<(), String> {
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    audio::start(&state, device, dir)
}

#[tauri::command]
fn audio_stop(state: State<'_, audio::AudioState>) -> Result<audio::Recording, String> {
    audio::stop(&state)
}

// ---------------------------------------------------------------- local files
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Writes the raw request body to the path in the `x-path` header (percent-encoded).
#[tauri::command]
fn save_bytes(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let path = request.headers().get("x-path").and_then(|v| v.to_str().ok()).map(percent_decode).ok_or("missing x-path header")?;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("expected raw bytes".into());
    };
    std::fs::write(&path, data).map_err(|e| format!("{}: {}", path, e))?;
    Ok(path)
}

/// A whole file as raw bytes (recorded audio for the MP4 export).
#[tauri::command]
fn read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    std::fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| format!("{}: {}", path, e))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared: Shared = Arc::new(link::Shared::default());
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(shared.clone())
        .manage(audio::AudioState::default())
        .invoke_handler(tauri::generate_handler![
            get_status, set_live, request_key, set_fps, list_ports, set_port, host_time, plugins, fs_card, fs_list, fs_download,
            fs_upload, fs_delete, fs_mkdir, fs_rename,
            audio_inputs, audio_start, audio_stop, save_bytes, read_bytes, plugin_settings, setting_set, setting_reset, plugin_clear, plugin_clear_state,
            fs_fetch, fs_put, local_files, plugin_open, plugin_restart
        ])
        .setup(move |app| {
            link::spawn(app.handle().clone(), shared.clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Ghost Companion");
}
