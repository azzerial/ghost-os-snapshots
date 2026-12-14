//! The USB serial link to the SP-404MKII (one background thread).
//!
//! Finds the device's CDC port (Roland VID 0x0582, PID 0x02E7), opens it, keeps the Ghost link
//! alive (HELLO every 400 ms, START while the screen is live), decodes what comes back and sends
//! it to every window as Tauri events: "link-status" LinkStatus, "frame" FrameEvent (and "log",
//! "panel", "panel-events", "monitor" if a developer build of Ghost OS sends them; the beta
//! firmware doesn't, and the beta app doesn't listen).
//! Requests (plugins, files) go through `Shared::request`, which waits for the reply with the
//! same seq. Set GHOST_FAKE=1 to run against a synthetic device.

use crate::protocol::{self, Applied, Decoder, FakeDevice, Packet, Parser};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const ROLAND_VID: u16 = 0x0582;
pub const SP404_PID: u16 = 0x02E7;

const HELLO_EVERY: Duration = Duration::from_millis(400);
const GHOST_SILENT: Duration = Duration::from_millis(1500);
const STATUS_EVERY: Duration = Duration::from_millis(250);

/// Milliseconds since the app started: the clock frames, panel events and audio share.
pub fn host_ms() -> f64 {
    static T0: OnceLock<Instant> = OnceLock::new();
    T0.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LinkStatus {
    /// "disconnected" | "connected" | "disabled" | "enabled" | "streaming"
    pub state: String,
    pub port: Option<String>,
    pub firmware: Option<String>,
    pub device_fps: Option<u8>,
    pub sent: u32,
    pub dropped: u32,
    pub rx_bytes_per_s: u32,
    pub bad_packets: u32,
    pub gaps: u32,
    pub message: Option<String>,
    pub fake: bool,
    pub link_on: bool,
    pub dev_access: bool,
    pub build_id: Option<u32>,
    pub uptime_ms: u32,
    pub events_lost: u16,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FrameEvent {
    pub no: u32,
    pub t_ms: u32,
    pub host_ms: f64,
    pub changed: bool,
    /// 1024 bytes: 128x64, 1 bit per pixel, row-major, MSB = leftmost, 1 = lit
    pub pixels: Vec<u8>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogEvent {
    pub from: u32,
    pub text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PanelEvent {
    pub t_ms: u32,
    pub host_ms: f64,
    pub kind: u8,
    pub id: u8,
    pub value: i16,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PortInfo {
    pub name: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub product: Option<String>,
    pub is_sp404: bool,
}

struct Pending {
    tx: Sender<Packet>,
    at: Instant,
}

pub enum Cmd {
    Request { kind: u8, payload: Vec<u8>, reply: Sender<Packet> },
}

pub struct Shared {
    pub live: AtomicBool,
    /// the screen rate asked for in START (5..30); the device streams on its own once connected
    pub fps: AtomicU8,
    pub key_req: AtomicBool,
    pub subs: AtomicU8,
    pub port_override: Mutex<Option<String>>,
    pub last: Mutex<LinkStatus>,
    pub reopen: AtomicBool,
    cmd_tx: Mutex<Sender<Cmd>>,
    cmd_rx: Mutex<Option<Receiver<Cmd>>>,
}

impl Default for Shared {
    fn default() -> Self {
        let (tx, rx) = mpsc::channel();
        Shared {
            live: AtomicBool::new(true),
            fps: AtomicU8::new(15),
            key_req: AtomicBool::new(false),
            subs: AtomicU8::new(protocol::SUB_LOG), // the device log: served in developer mode only ("log" events)
            port_override: Mutex::new(None),
            last: Mutex::new(LinkStatus { state: "disconnected".into(), ..Default::default() }),
            reopen: AtomicBool::new(false),
            cmd_tx: Mutex::new(tx),
            cmd_rx: Mutex::new(Some(rx)),
        }
    }
}

impl Shared {
    /// Sends a request and waits for its reply (blocking: call from a worker thread).
    pub fn request(&self, kind: u8, payload: Vec<u8>, timeout: Duration) -> Result<Packet, String> {
        let (tx, rx) = mpsc::channel();
        self.cmd_tx.lock().unwrap().send(Cmd::Request { kind, payload, reply: tx }).map_err(|_| "link stopped")?;
        rx.recv_timeout(timeout).map_err(|_| "no answer from the device (is it connected, with Ghost OS SA01 or later?)".to_string())
    }
}

pub fn list_ports() -> Vec<PortInfo> {
    let mut out: Vec<PortInfo> = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            let (vid, pid, product) = match &p.port_type {
                serialport::SerialPortType::UsbPort(u) => (Some(u.vid), Some(u.pid), u.product.clone()),
                _ => (None, None, None),
            };
            PortInfo { is_sp404: vid == Some(ROLAND_VID) && pid == Some(SP404_PID), name: p.port_name, vid, pid, product }
        })
        .collect();
    out.sort_by_key(|p| (!p.is_sp404, !p.name.contains("/cu."), p.name.clone()));
    out
}

fn find_port(shared: &Shared) -> Option<String> {
    if let Some(p) = shared.port_override.lock().unwrap().clone() {
        return Some(p);
    }
    let ports = list_ports();
    ports
        .iter()
        .find(|p| p.is_sp404 && (p.name.contains("/cu.") || !cfg!(target_os = "macos")))
        .or_else(|| ports.iter().find(|p| p.is_sp404))
        .or_else(|| ports.iter().find(|p| p.vid == Some(ROLAND_VID) && p.product.as_deref().map_or(false, |s| s.contains("404"))))
        .map(|p| p.name.clone())
}

fn publish(app: &AppHandle, shared: &Shared, st: LinkStatus) {
    *shared.last.lock().unwrap() = st.clone();
    let _ = app.emit("link-status", st);
}

fn screen_state_name(s: u8) -> &'static str {
    match s {
        0 => "disabled",
        3 => "streaming",
        _ => "enabled",
    }
}

/// Packets that aren't replies: turn them into events. Returns a key-frame request flag.
fn dispatch(app: &AppHandle, p: Packet, dec: &mut Decoder) -> bool {
    match p {
        Packet::Frame(f) => match dec.apply(&f) {
            Applied::Ok => {
                let _ = app.emit("frame", FrameEvent { no: f.no, t_ms: f.t_ms, host_ms: host_ms(), changed: f.changed, pixels: dec.screen.to_vec() });
                false
            }
            _ => true,
        },
        Packet::Log { from, text } => {
            let _ = app.emit("log", LogEvent { from, text });
            false
        }
        Packet::Events(ev) => {
            let now = host_ms();
            let v: Vec<PanelEvent> = ev.iter().map(|e| PanelEvent { t_ms: e.t_ms, host_ms: now, kind: e.kind, id: e.id, value: e.value }).collect();
            let _ = app.emit("panel-events", v);
            false
        }
        Packet::Panel(pn) => {
            let _ = app.emit("panel", pn);
            false
        }
        Packet::Monitor(m) => {
            let _ = app.emit("monitor", m);
            false
        }
        _ => false,
    }
}

pub fn spawn(app: AppHandle, shared: Arc<Shared>) {
    let rx = shared.cmd_rx.lock().unwrap().take().expect("link started twice");
    std::thread::Builder::new()
        .name("ghost-link".into())
        .spawn(move || {
            host_ms();
            if std::env::var("GHOST_FAKE").map_or(false, |v| v == "1") {
                fake_loop(&app, &shared, &rx);
            }
            loop {
                match find_port(&shared) {
                    None => {
                        publish(&app, &shared, LinkStatus { state: "disconnected".into(), ..Default::default() });
                        fail_pending_requests(&rx);
                        std::thread::sleep(Duration::from_millis(700));
                    }
                    Some(name) => {
                        let msg = run_port(&app, &shared, &rx, &name);
                        publish(&app, &shared, LinkStatus { state: "disconnected".into(), message: msg, ..Default::default() });
                        std::thread::sleep(Duration::from_millis(700));
                    }
                }
            }
        })
        .expect("spawn link thread");
}

/// No device: requests fail at once (their reply channel is dropped).
fn fail_pending_requests(rx: &Receiver<Cmd>) {
    while rx.try_recv().is_ok() {}
}

fn run_port(app: &AppHandle, shared: &Shared, rx: &Receiver<Cmd>, name: &str) -> Option<String> {
    let mut port = match serialport::new(name, 115_200).timeout(Duration::from_millis(5)).open() {
        Ok(p) => p,
        Err(e) => return Some(format!("cannot open {}: {}", name, e)),
    };
    let _ = port.write_data_terminal_ready(true);
    let opened = Instant::now();
    let mut parser = Parser::default();
    let mut dec = Decoder::default();
    let mut buf = [0u8; 8192];
    let mut pk = Vec::new();
    let mut seq: u8 = 0;
    let mut pending: HashMap<u8, Pending> = HashMap::new();
    let mut last_hello = Instant::now() - HELLO_EVERY;
    let mut last_start = Instant::now() - Duration::from_secs(10);
    let mut last_key = Instant::now() - Duration::from_secs(10);
    let mut last_pub = Instant::now() - STATUS_EVERY;
    let mut status: Option<(protocol::Status, Instant)> = None;
    let (mut rx_count, mut rx_t0, mut rx_rate) = (0u32, Instant::now(), 0u32);
    let mut prev_state = String::new();

    macro_rules! send {
        ($kind:expr, $payload:expr) => {{
            seq = seq.wrapping_add(1);
            if seq == 0 {
                seq = 1;
            }
            let s = seq;
            port.write_all(&protocol::packet($kind, s, $payload)).map(|_| s)
        }};
    }

    loop {
        if shared.reopen.swap(false, Ordering::SeqCst) {
            return Some("port changed".into());
        }
        let live = shared.live.load(Ordering::Relaxed);
        if last_hello.elapsed() >= HELLO_EVERY {
            if let Err(e) = send!(protocol::T_HELLO, &[protocol::PROTO, shared.subs.load(Ordering::Relaxed)]) {
                return Some(format!("write failed: {}", e));
            }
            last_hello = Instant::now();
        }
        if let Some((s, _)) = &status {
            let fps = shared.fps.load(Ordering::Relaxed);
            if live && s.state != 0 && (s.state != 3 || s.fps != fps) && last_start.elapsed() >= Duration::from_millis(1000) {
                let _ = send!(protocol::T_START, &[fps]);
                last_start = Instant::now();
            } else if !live && s.state == 3 && last_start.elapsed() >= Duration::from_millis(500) {
                let _ = send!(protocol::T_STOP, &[]);
                last_start = Instant::now();
            }
        }
        if shared.key_req.swap(false, Ordering::SeqCst) && last_key.elapsed() >= Duration::from_millis(200) {
            let _ = send!(protocol::T_KEY, &[]);
            last_key = Instant::now();
        }
        // requests from the commands (a few per loop)
        for _ in 0..4 {
            match rx.try_recv() {
                Ok(Cmd::Request { kind, payload, reply }) => match send!(kind, &payload) {
                    Ok(s) => {
                        pending.insert(s, Pending { tx: reply, at: Instant::now() });
                    }
                    Err(e) => return Some(format!("write failed: {}", e)),
                },
                Err(_) => break,
            }
        }
        pending.retain(|_, p| p.at.elapsed() < Duration::from_secs(5));

        match port.read(&mut buf) {
            Ok(n) if n > 0 => {
                rx_count += n as u32;
                parser.push(&buf[..n], &mut pk);
            }
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Some(format!("read failed: {}", e)),
        }
        for p in pk.drain(..) {
            if let Some(s) = p.reply_seq() {
                if let Some(w) = pending.remove(&s) {
                    let _ = w.tx.send(p);
                }
                continue;
            }
            if let Packet::Status(s) = p {
                status = Some((s, Instant::now()));
                continue;
            }
            if dispatch(app, p, &mut dec) && last_key.elapsed() >= Duration::from_millis(200) {
                let _ = send!(protocol::T_KEY, &[]);
                last_key = Instant::now();
            }
        }
        if rx_t0.elapsed() >= Duration::from_secs(1) {
            rx_rate = rx_count;
            rx_count = 0;
            rx_t0 = Instant::now();
        }

        let fresh = status.as_ref().filter(|(_, t)| t.elapsed() < Duration::from_millis(2000));
        let st = match fresh {
            Some((s, _)) => LinkStatus {
                state: screen_state_name(s.state).into(),
                port: Some(name.to_string()),
                firmware: Some(s.firmware.clone()),
                device_fps: Some(s.fps),
                sent: s.sent,
                dropped: s.dropped,
                rx_bytes_per_s: rx_rate,
                bad_packets: parser.bad,
                gaps: dec.gaps,
                message: None,
                fake: false,
                link_on: s.flags & 2 != 0,
                dev_access: s.flags & 1 != 0,
                build_id: Some(s.build_id),
                uptime_ms: s.uptime_ms,
                events_lost: s.events_lost,
            },
            None => LinkStatus {
                state: "connected".into(),
                port: Some(name.to_string()),
                rx_bytes_per_s: rx_rate,
                bad_packets: parser.bad,
                message: if opened.elapsed() >= GHOST_SILENT {
                    Some("USB port open, but Ghost OS doesn't answer (stock firmware, or Ghost menu > Settings > Companion app > Link is off)".into())
                } else {
                    None
                },
                ..Default::default()
            },
        };
        if st.state != prev_state || last_pub.elapsed() >= STATUS_EVERY {
            prev_state = st.state.clone();
            publish(app, shared, st);
            last_pub = Instant::now();
        }
    }
}

fn fake_loop(app: &AppHandle, shared: &Shared, rx: &Receiver<Cmd>) -> ! {
    let mut dev = FakeDevice::default();
    let mut parser = Parser::default();
    let mut dec = Decoder::default();
    let mut pk = Vec::new();
    let mut last_status = Instant::now();
    let mut n = 0u32;
    loop {
        let live = shared.live.load(Ordering::Relaxed);
        if live {
            parser.push(&dev.frame(66), &mut pk);
        } else {
            dev.t += 66;
        }
        n += 1;
        if n % 4 == 0 {
            parser.push(&dev.panel(), &mut pk);
        }
        if n % 30 == 0 {
            let line = format!("fake: tick {} (t = {} ms)\n", n, dev.t);
            parser.push(&dev.log(&line), &mut pk);
        }
        if last_status.elapsed() >= STATUS_EVERY {
            parser.push(&dev.status(live), &mut pk);
            last_status = Instant::now();
        }
        while let Ok(Cmd::Request { reply, .. }) = rx.try_recv() {
            drop(reply); // the fake device answers no requests
        }
        for p in pk.drain(..) {
            match p {
                Packet::Status(s) => publish(
                    app,
                    shared,
                    LinkStatus {
                        state: screen_state_name(s.state).into(),
                        port: Some("fake device".into()),
                        firmware: Some(s.firmware),
                        device_fps: Some(s.fps),
                        sent: s.sent,
                        fake: true,
                        link_on: true,
                        dev_access: true,
                        build_id: Some(s.build_id),
                        uptime_ms: s.uptime_ms,
                        ..Default::default()
                    },
                ),
                other => {
                    dispatch(app, other, &mut dec);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(66));
    }
}
