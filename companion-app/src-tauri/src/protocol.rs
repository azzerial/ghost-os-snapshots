//! Ghost OS USB link protocol (patches 066 / 067). Mirrors sdk/src/ghost-os/usblink.{c,h}.
//! Standard library only, so it can be tested without the Tauri toolchain:
//!     rustc --edition 2021 --test src/protocol.rs -o /tmp/proto && /tmp/proto
//!
//! Frame: 'G' 'S' type seq len16 payload[len] crc16, little-endian,
//! crc16 = CRC-16/CCITT-FALSE over type..payload.

pub const W: usize = 128;
pub const H: usize = 64;
pub const FRAME_BYTES: usize = W * H / 8;
pub const PROTO: u8 = 2;

// host -> device
pub const T_HELLO: u8 = 0x01;
pub const T_START: u8 = 0x02;
pub const T_STOP: u8 = 0x03;
pub const T_KEY: u8 = 0x04;
pub const T_INPUT: u8 = 0x05;
pub const T_PLUGINS: u8 = 0x06;
pub const T_MONITOR: u8 = 0x07;
pub const T_PEEK: u8 = 0x08;
pub const T_POKE: u8 = 0x09;
pub const T_FILE: u8 = 0x0A;
/// {op, ...}: a plugin's settings, clear data (C_*)
pub const T_PLUGCFG: u8 = 0x0B;
// device -> host
pub const T_STATUS: u8 = 0x81;
pub const T_FRAME: u8 = 0x82;
pub const T_LOG: u8 = 0x83;
pub const T_EVENTS: u8 = 0x84;
pub const T_PANEL: u8 = 0x85;
pub const T_PLUGINLIST: u8 = 0x86;
pub const T_MONDATA: u8 = 0x87;
pub const T_MEM: u8 = 0x88;
pub const T_ACK: u8 = 0x89;
pub const T_FILEREP: u8 = 0x8A;
pub const T_PLUGCFGREP: u8 = 0x8B;

pub const SUB_LOG: u8 = 0x01;
pub const SUB_INPUT: u8 = 0x02;
pub const SUB_PANEL: u8 = 0x04;
pub const SUB_MON: u8 = 0x08;

pub const K_RAW: u8 = 0;
pub const K_KEY: u8 = 1;
pub const K_DELTA: u8 = 2;

pub const F_LIST: u8 = 1;
pub const F_STAT: u8 = 2;
pub const F_READ: u8 = 3;
pub const F_WRITE: u8 = 4;
pub const F_DELETE: u8 = 5;
pub const F_MKDIR: u8 = 6;
pub const F_RENAME: u8 = 7;
pub const F_CLOSE: u8 = 8;
pub const F_CARD: u8 = 9;

pub const C_LIST: u8 = 1;
pub const C_SET: u8 = 2;
pub const C_RESET: u8 = 3;
pub const C_CLEAR: u8 = 4;
pub const C_STATE: u8 = 5;
pub const C_OPEN: u8 = 6;
pub const C_RESTART: u8 = 7;

/// GHOST_SET_* (sdk/src/plugin-sdk/include/ghost/settings.h)
pub const SET_GROUP: u8 = 0;
pub const SET_Q16: u8 = 4;

pub const PAYLOAD_MAX: usize = 12 + FRAME_BYTES;
const HDR: usize = 6;

pub fn status_text(code: u8) -> &'static str {
    match code {
        0 => "ok",
        1 => "bad request",
        2 => "denied: turn on Developer mode on the device (Ghost menu > Settings > Companion app)",
        3 => "address not allowed",
        4 => "not found",
        5 => "card I/O error",
        6 => "device busy (event queue full)",
        7 => "name not supported (ASCII names only for this operation)",
        8 => "no SD card",
        9 => "another transfer is in progress",
        _ => "error",
    }
}

pub fn crc16(data: &[u8]) -> u16 {
    let mut c: u16 = 0xFFFF;
    for &b in data {
        c ^= (b as u16) << 8;
        for _ in 0..8 {
            c = if c & 0x8000 != 0 { (c << 1) ^ 0x1021 } else { c << 1 };
        }
    }
    c
}

/// Any packet.
pub fn packet(kind: u8, seq: u8, payload: &[u8]) -> Vec<u8> {
    let mut p = vec![b'G', b'S', kind, seq];
    p.extend_from_slice(&(payload.len() as u16).to_le_bytes());
    p.extend_from_slice(payload);
    let c = crc16(&p[2..]);
    p.extend_from_slice(&c.to_le_bytes());
    p
}

pub fn hello(seq: u8, subs: u8) -> Vec<u8> {
    packet(T_HELLO, seq, &[PROTO, subs])
}

/// {len u8, bytes} as file requests take paths.
pub fn path_field(path: &str) -> Vec<u8> {
    let b = path.as_bytes();
    let n = b.len().min(255);
    let mut v = vec![n as u8];
    v.extend_from_slice(&b[..n]);
    v
}

/// RLE: c < 0x80: c+1 zero bytes; c >= 0x80: c-0x7f literal bytes follow.
pub fn rle_decode(input: &[u8], out_len: usize) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(out_len);
    let mut i = 0;
    while i < input.len() {
        let c = input[i];
        i += 1;
        if c < 0x80 {
            let r = c as usize + 1;
            if out.len() + r > out_len {
                return None;
            }
            out.resize(out.len() + r, 0);
        } else {
            let r = c as usize - 0x7f;
            if i + r > input.len() || out.len() + r > out_len {
                return None;
            }
            out.extend_from_slice(&input[i..i + r]);
            i += r;
        }
    }
    if out.len() == out_len { Some(out) } else { None }
}

/// Same encoder as the device (used by the fake device).
pub fn rle_encode(a: &[u8], b: Option<&[u8]>) -> Vec<u8> {
    let byte = |i: usize| a[i] ^ b.map_or(0, |b| b[i]);
    let n = a.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        if byte(i) == 0 {
            let mut r = 1;
            while i + r < n && r < 128 && byte(i + r) == 0 {
                r += 1;
            }
            out.push((r - 1) as u8);
            i += r;
        } else {
            let s = i;
            let mut r = 0;
            while i < n && r < 128 {
                if byte(i) == 0 && (i + 1 >= n || byte(i + 1) == 0) {
                    break;
                }
                i += 1;
                r += 1;
            }
            out.push((0x7f + r) as u8);
            for k in 0..r {
                out.push(byte(s + k));
            }
        }
    }
    out
}

fn le16(p: &[u8]) -> u16 {
    u16::from_le_bytes([p[0], p[1]])
}
fn le32(p: &[u8]) -> u32 {
    u32::from_le_bytes([p[0], p[1], p[2], p[3]])
}
fn cstr(p: &[u8]) -> String {
    let n = p.iter().position(|&c| c == 0).unwrap_or(p.len());
    String::from_utf8_lossy(&p[..n]).trim().to_string()
}

#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Status {
    pub proto: u8,
    pub state: u8, // screen: 0 disabled, 1 enabled, 2 connected, 3 streaming
    pub enabled: bool,
    pub fps: u8,
    pub flags: u8, // 1 = developer access, 2 = link on
    pub firmware: String,
    pub uptime_ms: u32,
    pub sent: u32,
    pub dropped: u32,
    pub bytes: u32,
    pub build_id: u32,
    pub subs: u8,
    pub events_lost: u16,
}

#[derive(Debug, Clone)]
pub struct Frame {
    pub no: u32,
    pub t_ms: u32,
    pub kind: u8,
    pub changed: bool,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct InputEvent {
    pub t_ms: u32,
    pub kind: u8, // sp_event_t type: 5 on, 6 off, 7 encoder, 9 knob, 16 pad on, 17 pad off, 18 pressure
    pub id: u8,
    pub value: i16,
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Led {
    pub base: u32,
    pub mode: u8,
    pub overlay: u32,
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Panel {
    pub leds: Vec<Led>,
    pub knobs: Vec<Option<u8>>,
    pub held: Vec<u8>, // key ids held
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct PluginCpu {
    pub index: u8,
    pub state: u8,
    pub cpu_pm: u16,
    pub calls_per_s: u16,
    pub overruns: u8,
    pub jobs: u8,
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Task {
    pub id: u8,
    pub state: u8,
    pub pri: u8,
    pub base_pri: u8,
    pub wait: u16,
    pub name: String,
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Monitor {
    pub cpu_load: u16,
    pub cpu_avg: u16,
    pub cpu_max: u16,
    pub cpu_ok: bool,
    pub heap: [u32; 4], // total, free, largest, min free
    pub sysmem: [u32; 4],
    pub ghost_ram: [u32; 2], // used, size
    pub arena: [u32; 2],
    pub log_head: u32,
    pub ui_ticks: u32,
    pub uptime_ms: u32,
    pub evq: [u16; 3], // depth, max, size
    pub page_shown: bool,
    pub page_owner: i8,
    pub page_title: String,
    pub plugins: Vec<PluginCpu>,
    pub tasks: Vec<Task>,
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct PluginInfo {
    pub index: u8,
    pub state: u8, // 0 running, 1 starting, 2 slow (stopped), 3 stopped, 4 not started, 5 safe mode
    pub overruns: u8,
    pub jobs: u8,
    pub version: u32,
    pub cpu_pm: u16,
    pub calls_per_s: u16,
    pub calls: u32,
    pub max_us: u32,
    pub max_pre_us: u32,
    pub preempted: u32,
    pub state_addr: u32,
    pub state_size: u32,
    pub store_size: u32,
    pub desc_addr: u32,
    pub name: String,
}

#[derive(Debug, Clone)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct PluginList {
    pub page_shown: bool,
    pub page_owner: i8,
    pub page_title: String,
    pub plugins: Vec<PluginInfo>,
}

/// One declared setting of a plugin (PLUGCFG LIST). Q16 kinds: value / min / max / step /
/// default are Q16.16 (shown with `decimals` digits).
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "json", derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Setting {
    pub index: u8,
    pub kind: u8, // 0 group header, 1 int, 2 bool, 3 enum, 4 q16
    pub has_value: bool,
    pub has_default: bool,
    pub decimals: u8,
    pub value: i32,
    pub min: i32,
    pub max: i32,
    pub step: i32,
    pub default: i32,
    pub id: String,
    pub name: String,
    pub unit: String,
    pub choices: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SettingsPage {
    pub plugin: u8,
    pub total: u8,
    pub from: u8,
    pub settings: Vec<Setting>,
}

fn str8(p: &[u8], o: &mut usize) -> Option<String> {
    let n = *p.get(*o)? as usize;
    let s = String::from_utf8_lossy(p.get(*o + 1..*o + 1 + n)?).to_string();
    *o += 1 + n;
    Some(s)
}

/// PLUGCFG LIST reply data (after op, status).
pub fn parse_settings(p: &[u8]) -> Option<SettingsPage> {
    if p.len() < 4 {
        return None;
    }
    let (plugin, total, from, n) = (p[0], p[1], p[2], p[3] as usize);
    let mut o = 4;
    let mut settings = Vec::with_capacity(n);
    for _ in 0..n {
        let q = p.get(o..o + 24)?;
        let i32at = |k: usize| le32(&q[k..]) as i32;
        let (index, kind, flags, decimals) = (q[0], q[1], q[2], q[3]);
        let (value, min, max, step, default) = (i32at(4), i32at(8), i32at(12), i32at(16), i32at(20));
        o += 24;
        let id = str8(p, &mut o)?;
        let name = str8(p, &mut o)?;
        let unit = str8(p, &mut o)?;
        let nch = *p.get(o)? as usize;
        o += 1;
        let mut choices = Vec::with_capacity(nch);
        for _ in 0..nch {
            choices.push(str8(p, &mut o)?);
        }
        settings.push(Setting {
            index, kind, has_value: flags & 1 != 0, has_default: flags & 2 != 0, decimals,
            value, min, max, step, default, id, name, unit, choices,
        });
    }
    if o != p.len() {
        return None;
    }
    Some(SettingsPage { plugin, total, from, settings })
}

#[derive(Debug, Clone)]
pub enum Packet {
    Status(Status),
    Frame(Frame),
    Log { from: u32, text: String },
    Events(Vec<InputEvent>),
    Panel(Panel),
    Monitor(Monitor),
    /// replies: seq = the request's seq
    Plugins { seq: u8, list: PluginList },
    Mem { seq: u8, status: u8, addr: u32, data: Vec<u8> },
    Ack { seq: u8, status: u8 },
    File { seq: u8, op: u8, status: u8, data: Vec<u8> },
    PlugCfg { seq: u8, op: u8, status: u8, data: Vec<u8> },
    Other(u8),
}

impl Packet {
    pub fn reply_seq(&self) -> Option<u8> {
        match self {
            Packet::Plugins { seq, .. } | Packet::Mem { seq, .. } | Packet::Ack { seq, .. } | Packet::File { seq, .. }
            | Packet::PlugCfg { seq, .. } => Some(*seq),
            _ => None,
        }
    }
}

fn parse_monitor(p: &[u8]) -> Option<Monitor> {
    if p.len() < 93 {
        return None;
    }
    let mut m = Monitor {
        cpu_load: le16(p),
        cpu_avg: le16(&p[2..]),
        cpu_max: le16(&p[4..]),
        cpu_ok: p[7] != 0,
        heap: [le32(&p[8..]), le32(&p[12..]), le32(&p[16..]), le32(&p[20..])],
        sysmem: [le32(&p[24..]), le32(&p[28..]), le32(&p[32..]), le32(&p[36..])],
        ghost_ram: [le32(&p[40..]), le32(&p[44..])],
        arena: [le32(&p[48..]), le32(&p[52..])],
        log_head: le32(&p[56..]),
        ui_ticks: le32(&p[60..]),
        uptime_ms: le32(&p[64..]),
        evq: [le16(&p[68..]), le16(&p[70..]), le16(&p[72..])],
        page_shown: p[74] != 0,
        page_owner: p[75] as i8,
        page_title: cstr(&p[76..92]),
        plugins: vec![],
        tasks: vec![],
    };
    let mut o = 92;
    let np = p[o] as usize;
    o += 1;
    for _ in 0..np {
        if o + 8 > p.len() {
            return None;
        }
        m.plugins.push(PluginCpu {
            index: p[o],
            state: p[o + 1],
            cpu_pm: le16(&p[o + 2..]),
            calls_per_s: le16(&p[o + 4..]),
            overruns: p[o + 6],
            jobs: p[o + 7],
        });
        o += 8;
    }
    if o >= p.len() {
        return Some(m);
    }
    let nt = p[o] as usize;
    o += 1;
    for _ in 0..nt {
        if o + 20 > p.len() {
            return None;
        }
        m.tasks.push(Task {
            id: p[o],
            state: p[o + 1],
            pri: p[o + 2],
            base_pri: p[o + 3],
            wait: le16(&p[o + 4..]),
            name: cstr(&p[o + 6..o + 20]),
        });
        o += 20;
    }
    Some(m)
}

fn parse_plugins(p: &[u8]) -> Option<PluginList> {
    if p.len() < 4 {
        return None;
    }
    let tl = p[2] as usize;
    if 3 + tl + 1 > p.len() {
        return None;
    }
    let mut l = PluginList {
        page_shown: p[0] != 0,
        page_owner: p[1] as i8,
        page_title: String::from_utf8_lossy(&p[3..3 + tl]).to_string(),
        plugins: vec![],
    };
    let mut o = 3 + tl;
    let n = p[o] as usize;
    o += 1;
    for _ in 0..n {
        if o + 45 > p.len() {
            return None;
        }
        let nl = p[o + 44] as usize;
        if o + 45 + nl > p.len() {
            return None;
        }
        l.plugins.push(PluginInfo {
            index: p[o],
            state: p[o + 1],
            overruns: p[o + 2],
            jobs: p[o + 3],
            version: le32(&p[o + 4..]),
            cpu_pm: le16(&p[o + 8..]),
            calls_per_s: le16(&p[o + 10..]),
            calls: le32(&p[o + 12..]),
            max_us: le32(&p[o + 16..]),
            max_pre_us: le32(&p[o + 20..]),
            preempted: le32(&p[o + 24..]),
            state_addr: le32(&p[o + 28..]),
            state_size: le32(&p[o + 32..]),
            store_size: le32(&p[o + 36..]),
            desc_addr: le32(&p[o + 40..]),
            name: String::from_utf8_lossy(&p[o + 45..o + 45 + nl]).to_string(),
        });
        o += 45 + nl;
    }
    Some(l)
}

fn parse_panel(p: &[u8]) -> Option<Panel> {
    let nl = *p.first()? as usize;
    let mut o = 1;
    let mut leds = Vec::with_capacity(nl);
    for _ in 0..nl {
        if o + 7 > p.len() {
            return None;
        }
        let rgb = |q: &[u8]| (q[0] as u32) << 16 | (q[1] as u32) << 8 | q[2] as u32;
        leds.push(Led { base: rgb(&p[o..]), mode: p[o + 3], overlay: rgb(&p[o + 4..]) });
        o += 7;
    }
    let nk = *p.get(o)? as usize;
    o += 1;
    let knobs = p.get(o..o + nk)?.iter().map(|&v| if v == 0xFF { None } else { Some(v) }).collect();
    o += nk;
    let nb = *p.get(o)? as usize;
    o += 1;
    let bits = p.get(o..o + nb)?;
    let held = (0..nb * 8).filter(|&i| bits[i / 8] & (1 << (i % 8)) != 0).map(|i| i as u8).collect();
    Some(Panel { leds, knobs, held })
}

fn parse_payload(kind: u8, p: &[u8]) -> Option<Packet> {
    Some(match kind {
        T_STATUS => {
            if p.len() < 36 {
                return None;
            }
            Packet::Status(Status {
                proto: p[0],
                state: p[1],
                enabled: p[2] != 0,
                fps: p[3],
                flags: p[7],
                firmware: String::from_utf8_lossy(&p[8..12]).trim().to_string(),
                uptime_ms: le32(&p[12..]),
                sent: le32(&p[16..]),
                dropped: le32(&p[20..]),
                bytes: le32(&p[24..]),
                build_id: le32(&p[28..]),
                subs: p[32],
                events_lost: le16(&p[34..]),
            })
        }
        T_FRAME => {
            if p.len() < 12 {
                return None;
            }
            let n = le16(&p[10..]) as usize;
            if 12 + n != p.len() {
                return None;
            }
            Packet::Frame(Frame { no: le32(p), t_ms: le32(&p[4..]), kind: p[8], changed: p[9] & 1 != 0, data: p[12..].to_vec() })
        }
        T_LOG => {
            if p.len() < 4 {
                return None;
            }
            Packet::Log { from: le32(p), text: String::from_utf8_lossy(&p[4..]).to_string() }
        }
        T_EVENTS => {
            let n = *p.first()? as usize;
            if p.len() != 1 + n * 8 {
                return None;
            }
            Packet::Events(
                (0..n)
                    .map(|i| {
                        let q = &p[1 + i * 8..];
                        InputEvent { t_ms: le32(q), kind: q[4], id: q[5], value: le16(&q[6..]) as i16 }
                    })
                    .collect(),
            )
        }
        T_PANEL => Packet::Panel(parse_panel(p)?),
        T_MONDATA => Packet::Monitor(parse_monitor(p)?),
        T_PLUGINLIST => Packet::Plugins { seq: *p.first()?, list: parse_plugins(&p[1..])? },
        T_MEM => {
            if p.len() < 2 {
                return None;
            }
            let addr = if p.len() >= 6 { le32(&p[2..]) } else { 0 };
            Packet::Mem { seq: p[0], status: p[1], addr, data: p.get(6..).unwrap_or(&[]).to_vec() }
        }
        T_ACK => Packet::Ack { seq: *p.first()?, status: *p.get(1)? },
        T_FILEREP => {
            if p.len() < 3 {
                return None;
            }
            Packet::File { seq: p[0], op: p[1], status: p[2], data: p[3..].to_vec() }
        }
        T_PLUGCFGREP => {
            if p.len() < 3 {
                return None;
            }
            Packet::PlugCfg { seq: p[0], op: p[1], status: p[2], data: p[3..].to_vec() }
        }
        k => Packet::Other(k),
    })
}

/// Byte stream -> packets. Skips anything that isn't a valid Ghost frame (stock App traffic,
/// line noise) and resynchronises on the next "GS".
#[derive(Default)]
pub struct Parser {
    buf: Vec<u8>,
    pub bad: u32,
}

impl Parser {
    pub fn push(&mut self, data: &[u8], out: &mut Vec<Packet>) {
        self.buf.extend_from_slice(data);
        let mut i = 0;
        loop {
            while i + 1 < self.buf.len() && !(self.buf[i] == b'G' && self.buf[i + 1] == b'S') {
                i += 1;
            }
            if i + HDR > self.buf.len() {
                break;
            }
            let len = le16(&self.buf[i + 4..]) as usize;
            if len > PAYLOAD_MAX {
                self.bad += 1;
                i += 1;
                continue;
            }
            if i + HDR + len + 2 > self.buf.len() {
                break;
            }
            let crc = le16(&self.buf[i + HDR + len..]);
            if crc != crc16(&self.buf[i + 2..i + HDR + len]) {
                self.bad += 1;
                i += 1;
                continue;
            }
            match parse_payload(self.buf[i + 2], &self.buf[i + HDR..i + HDR + len]) {
                Some(p) => out.push(p),
                None => self.bad += 1,
            }
            i += HDR + len + 2;
        }
        self.buf.drain(..i.min(self.buf.len()));
        if self.buf.len() > 1 << 16 {
            self.buf.clear();
        }
    }
}

/// Frames -> the current 1-bit screen.
pub struct Decoder {
    pub screen: [u8; FRAME_BYTES],
    pub have_key: bool,
    pub last_no: Option<u32>,
    pub gaps: u32,
}

impl Default for Decoder {
    fn default() -> Self {
        Decoder { screen: [0; FRAME_BYTES], have_key: false, last_no: None, gaps: 0 }
    }
}

pub enum Applied {
    Ok,
    NeedKey,
    Bad,
}

impl Decoder {
    pub fn apply(&mut self, f: &Frame) -> Applied {
        let gap = matches!(self.last_no, Some(n) if f.no != n.wrapping_add(1));
        self.last_no = Some(f.no);
        match f.kind {
            K_RAW => {
                if f.data.len() != FRAME_BYTES {
                    return Applied::Bad;
                }
                self.screen.copy_from_slice(&f.data);
                self.have_key = true;
            }
            K_KEY => match rle_decode(&f.data, FRAME_BYTES) {
                Some(d) => {
                    self.screen.copy_from_slice(&d);
                    self.have_key = true;
                }
                None => return Applied::Bad,
            },
            K_DELTA => {
                if !self.have_key || gap {
                    if gap {
                        self.gaps += 1;
                    }
                    self.have_key = false;
                    return Applied::NeedKey;
                }
                match rle_decode(&f.data, FRAME_BYTES) {
                    Some(d) => {
                        for (s, x) in self.screen.iter_mut().zip(d) {
                            *s ^= x;
                        }
                    }
                    None => return Applied::Bad,
                }
            }
            _ => return Applied::Bad,
        }
        Applied::Ok
    }
}

/// Synthetic device for `GHOST_FAKE=1` (UI work without hardware).
pub struct FakeDevice {
    prev: [u8; FRAME_BYTES],
    no: u32,
    seq: u8,
    pub t: u32,
    log_pos: u32,
}

impl Default for FakeDevice {
    fn default() -> Self {
        FakeDevice { prev: [0; FRAME_BYTES], no: 0, seq: 0, t: 0, log_pos: 0 }
    }
}

impl FakeDevice {
    fn next_seq(&mut self) -> u8 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    pub fn status(&mut self, streaming: bool) -> Vec<u8> {
        let mut p = vec![PROTO, if streaming { 3 } else { 2 }, 1, 15, W as u8, H as u8, 1, 3];
        p.extend_from_slice(b"FAKE");
        for v in [self.t, self.no, 0, 0, 0] {
            p.extend_from_slice(&v.to_le_bytes());
        }
        p.extend_from_slice(&[0x0f, 0, 0, 0]);
        let s = self.next_seq();
        packet(T_STATUS, s, &p)
    }

    pub fn log(&mut self, text: &str) -> Vec<u8> {
        let mut p = self.log_pos.to_le_bytes().to_vec();
        p.extend_from_slice(text.as_bytes());
        self.log_pos += text.len() as u32;
        let s = self.next_seq();
        packet(T_LOG, s, &p)
    }

    pub fn panel(&mut self) -> Vec<u8> {
        let mut p = vec![50u8];
        let ph = self.t / 250;
        for k in 0..50u32 {
            let on = k < 16 && (k + ph) % 5 == 0;
            let base: u32 = if k < 16 { [0x200000, 0x002000, 0x000020, 0x202000][(k % 4) as usize] } else if k % 7 == 0 { 0x40 } else { 0 };
            p.extend_from_slice(&[(base >> 16) as u8, (base >> 8) as u8, base as u8, if on { 1 } else { 0 }]);
            p.extend_from_slice(&[0xff, 0x60, 0x00]);
        }
        p.push(4);
        p.extend_from_slice(&[((self.t / 40) % 128) as u8, 64, 0, 127]);
        p.push(11);
        p.extend_from_slice(&[0; 11]);
        let s = self.next_seq();
        packet(T_PANEL, s, &p)
    }

    pub fn frame(&mut self, dt_ms: u32) -> Vec<u8> {
        self.t += dt_ms;
        let mut cur = [0u8; FRAME_BYTES];
        let mut set = |x: usize, y: usize| cur[y * (W / 8) + x / 8] |= 0x80 >> (x % 8);
        let ph = (self.t / 16) as usize;
        let bx = ph % (2 * (W - 24));
        let bx = if bx > W - 24 { 2 * (W - 24) - bx } else { bx };
        let by = (ph / 3) % (2 * (H - 24));
        let by = if by > H - 24 { 2 * (H - 24) - by } else { by };
        for y in by..by + 20 {
            for x in bx..bx + 20 {
                if y == by || y == by + 19 || x == bx || x == bx + 19 || (x + y) % 4 == 0 {
                    set(x, y);
                }
            }
        }
        let bar = (self.t / 10 % 1000) as usize * (W - 8) / 1000;
        for x in 4..4 + bar {
            set(x, H - 3);
        }
        let key = self.no % 30 == 0;
        let data = rle_encode(&cur, if key { None } else { Some(&self.prev) });
        let mut p = Vec::new();
        p.extend_from_slice(&self.no.to_le_bytes());
        p.extend_from_slice(&self.t.to_le_bytes());
        p.push(if key { K_KEY } else { K_DELTA });
        p.push((cur != self.prev) as u8);
        p.extend_from_slice(&(data.len() as u16).to_le_bytes());
        p.extend_from_slice(&data);
        self.prev = cur;
        self.no += 1;
        let s = self.next_seq();
        packet(T_FRAME, s, &p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_check_value() {
        assert_eq!(crc16(b"123456789"), 0x29B1);
    }

    #[test]
    fn hello_layout() {
        let p = hello(7, SUB_LOG | SUB_MON);
        assert_eq!(&p[..8], &[b'G', b'S', T_HELLO, 7, 2, 0, PROTO, 0x09]);
        assert_eq!(le16(&p[8..]), crc16(&p[2..8]));
    }

    #[test]
    fn rle_round_trip() {
        let mut seed = 12345u32;
        let mut rnd = || {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
            (seed >> 16) as u8
        };
        for t in 0..200 {
            let a: Vec<u8> = (0..FRAME_BYTES).map(|i| match t % 3 { 0 => 0, 1 => if rnd() % 7 == 0 { rnd() } else { 0 }, _ => (i / 5) as u8 }).collect();
            let b: Vec<u8> = (0..FRAME_BYTES).map(|_| rnd()).collect();
            let e = rle_encode(&a, Some(&b));
            let d = rle_decode(&e, FRAME_BYTES).unwrap();
            for i in 0..FRAME_BYTES {
                assert_eq!(d[i], a[i] ^ b[i]);
            }
        }
        assert_eq!(rle_encode(&[0u8; FRAME_BYTES], None).len(), 8);
        assert!(rle_decode(&[0x7f], FRAME_BYTES).is_none());
    }

    /// The stream written by the device-side host test (sdk/src/tools/tests/test_usblink.c), decoded here
    /// exactly as the device code encoded it. snapshot-alpha-01: the beta link sends STATUS, FRAME
    /// and the PLUGINLIST / FILEREP replies only (no log, events, panel, monitor or memory).
    #[test]
    fn golden_stream_from_device_code() {
        let stream = include_bytes!("../tests/golden/stream.gss");
        let last = include_bytes!("../tests/golden/last_frame.raw");
        let mut parser = Parser::default();
        let mut dec = Decoder::default();
        let mut pk = Vec::new();
        parser.push(&[0x52, 0x4c, 0x47, 0x00, 0x12, b'G', b'S', 0x82, 0, 3, 0, 1, 2, 3, 9, 9], &mut pk);
        let bad0 = parser.bad;
        for chunk in stream.chunks(37) {
            parser.push(chunk, &mut pk);
        }
        let (mut frames, mut statuses) = (0, 0);
        let (mut plugins, mut file, mut settings) = (false, false, false);
        for p in &pk {
            match p {
                Packet::Frame(f) => {
                    assert!(matches!(dec.apply(f), Applied::Ok));
                    frames += 1;
                }
                Packet::Status(s) => {
                    assert_eq!(s.firmware, "X067");
                    assert_eq!(s.flags, 2, "link on, no developer access");
                    assert!(s.enabled, "streaming on its own once the app is there");
                    assert_eq!(s.fps, 20, "the rate START asked for");
                    assert_eq!(s.subs, 0);
                    statuses += 1;
                }
                Packet::Plugins { list, .. } => {
                    assert_eq!(list.page_title, "Seq");
                    assert_eq!(list.plugins.len(), 2);
                    assert_eq!(list.plugins[0].name, "hello");
                    assert_eq!(list.plugins[0].version, 0x010203);
                    assert_eq!(list.plugins[1].cpu_pm, 11);
                    plugins = true
                }
                Packet::File { op, status, data, .. } => {
                    assert_eq!((*op, *status), (F_LIST, 0));
                    assert_eq!(le16(&data[2..]), 3);
                    file = true
                }
                Packet::PlugCfg { op, status, data, .. } => {
                    assert_eq!((*op, *status), (C_LIST, 0));
                    let pg = parse_settings(data).expect("settings page");
                    assert_eq!((pg.plugin, pg.total, pg.from), (0, 3, 0));
                    assert_eq!(pg.settings.len(), 3);
                    assert_eq!(pg.settings[0].kind, SET_GROUP);
                    assert_eq!(pg.settings[0].name, "Pads");
                    let v = &pg.settings[1];
                    assert_eq!((v.id.as_str(), v.name.as_str(), v.unit.as_str()), ("velocity", "Velocity", "%"));
                    assert_eq!((v.value, v.min, v.max, v.step, v.default, v.has_value, v.has_default), (100, 0, 127, 5, 100, true, true));
                    assert_eq!(pg.settings[2].choices, vec!["Gate".to_string(), "Trig".to_string()]);
                    settings = true
                }
                Packet::Log { .. } | Packet::Panel(_) | Packet::Monitor(_) | Packet::Events(_) | Packet::Mem { .. } => {
                    panic!("the beta link sends no developer streams")
                }
                Packet::Ack { .. } => {}
                Packet::Other(k) => panic!("unexpected packet {:#x}", k),
            }
        }
        assert!(frames >= 40, "frames {}", frames);
        assert!(statuses >= 2);
        assert!(plugins && file && settings);
        assert!(bad0 >= 1);
        assert_eq!(&dec.screen[..], &last[..]);
    }

    #[test]
    fn delta_without_key_asks_for_key() {
        let mut dev = FakeDevice::default();
        let _first = dev.frame(66);
        let mut parser = Parser::default();
        let mut pk = Vec::new();
        parser.push(&dev.frame(66), &mut pk);
        let mut dec = Decoder::default();
        match &pk[0] {
            Packet::Frame(f) => assert!(matches!(dec.apply(f), Applied::NeedKey)),
            _ => panic!(),
        }
    }

    #[test]
    fn fake_device_decodes() {
        let mut dev = FakeDevice::default();
        let mut parser = Parser::default();
        let mut dec = Decoder::default();
        let mut pk = Vec::new();
        parser.push(&dev.status(true), &mut pk);
        parser.push(&dev.panel(), &mut pk);
        parser.push(&dev.log("fake: hello\n"), &mut pk);
        for _ in 0..100 {
            parser.push(&dev.frame(66), &mut pk);
        }
        let mut n = 0;
        for p in &pk {
            if let Packet::Frame(f) = p {
                assert!(matches!(dec.apply(f), Applied::Ok));
                n += 1;
            }
        }
        assert_eq!(n, 100);
        assert_eq!(parser.bad, 0);
        assert!(matches!(pk[1], Packet::Panel(_)));
        assert_eq!(dec.screen, dev.prev);
    }
}
