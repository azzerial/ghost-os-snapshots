//! Audio recording from the SP-404MKII's USB audio (or any input) to a 16-bit WAV file, on
//! the same clock as the screen frames (link::host_ms), so MP4 export can line them up.
//! cpal streams are not Send on macOS: each recording runs on its own thread.

use crate::link::host_ms;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Serialize;
use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Recording {
    pub path: String,
    pub device: String,
    pub sample_rate: u32,
    pub channels: u16,
    /// host_ms of the first sample
    pub start_host_ms: f64,
    pub frames: u64,
}

pub struct Recorder {
    stop: Sender<()>,
    thread: JoinHandle<Result<Recording, String>>,
}

#[derive(Default)]
pub struct AudioState {
    pub rec: Mutex<Option<Recorder>>,
}

pub fn inputs() -> Vec<String> {
    let host = cpal::default_host();
    let mut v: Vec<String> = host.input_devices().map(|d| d.filter_map(|d| d.name().ok()).collect()).unwrap_or_default();
    v.sort_by_key(|n| !n.contains("404"));
    v
}

fn pick(name: Option<String>) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    let devs: Vec<cpal::Device> = host.input_devices().map_err(|e| e.to_string())?.collect();
    let want = name.unwrap_or_default();
    if !want.is_empty() {
        if let Some(d) = devs.into_iter().find(|d| d.name().map_or(false, |n| n == want)) {
            return Ok(d);
        }
        return Err(format!("audio input '{}' not found", want));
    }
    // auto: the SP-404MKII if present
    let host = cpal::default_host();
    if let Ok(mut it) = host.input_devices() {
        if let Some(d) = it.find(|d| d.name().map_or(false, |n| n.contains("404"))) {
            return Ok(d);
        }
    }
    host.default_input_device().ok_or_else(|| "no audio input".to_string())
}

fn wav_header(w: &mut impl Write, sr: u32, ch: u16, data_bytes: u32) -> std::io::Result<()> {
    let block = ch as u32 * 2;
    w.write_all(b"RIFF")?;
    w.write_all(&(36 + data_bytes).to_le_bytes())?;
    w.write_all(b"WAVEfmt ")?;
    w.write_all(&16u32.to_le_bytes())?;
    w.write_all(&1u16.to_le_bytes())?;
    w.write_all(&ch.to_le_bytes())?;
    w.write_all(&sr.to_le_bytes())?;
    w.write_all(&(sr * block).to_le_bytes())?;
    w.write_all(&(block as u16).to_le_bytes())?;
    w.write_all(&16u16.to_le_bytes())?;
    w.write_all(b"data")?;
    w.write_all(&data_bytes.to_le_bytes())
}

pub fn start(state: &AudioState, device: Option<String>, dir: PathBuf) -> Result<(), String> {
    let mut slot = state.rec.lock().unwrap();
    if slot.is_some() {
        return Err("already recording".into());
    }
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let thread = std::thread::spawn(move || -> Result<Recording, String> {
        let dev = match pick(device) {
            Ok(d) => d,
            Err(e) => {
                let _ = ready_tx.send(Err(e.clone()));
                return Err(e);
            }
        };
        let dname = dev.name().unwrap_or_default();
        let cfg = dev.default_input_config().map_err(|e| e.to_string())?;
        let fmt = cfg.sample_format();
        let sc: cpal::StreamConfig = cfg.into();
        let (sr, ch) = (sc.sample_rate.0, sc.channels);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(format!("ghost-audio-{}.wav", std::process::id() as u64 * 1000 + (host_ms() as u64 % 1000)));
        let mut file = BufWriter::new(File::create(&path).map_err(|e| e.to_string())?);
        wav_header(&mut file, sr, ch, 0).map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel::<Vec<i16>>();
        let first = Arc::new(Mutex::new(None::<f64>));
        let first_cb = first.clone();
        let note_first = move |n: usize| {
            let mut f = first_cb.lock().unwrap();
            if f.is_none() {
                // the first buffer ends now: its first sample was n frames earlier
                *f = Some(host_ms() - n as f64 * 1000.0 / sr as f64);
            }
        };
        let err = |e: cpal::StreamError| eprintln!("audio: {}", e);
        let stream = match fmt {
            cpal::SampleFormat::F32 => {
                let tx = tx.clone();
                let nf = note_first.clone();
                dev.build_input_stream(&sc, move |d: &[f32], _: &cpal::InputCallbackInfo| {
                    nf(d.len() / ch as usize);
                    let _ = tx.send(d.iter().map(|&s| (s.clamp(-1.0, 1.0) * 32767.0) as i16).collect());
                }, err, None)
            }
            cpal::SampleFormat::I16 => {
                let tx = tx.clone();
                let nf = note_first.clone();
                dev.build_input_stream(&sc, move |d: &[i16], _: &cpal::InputCallbackInfo| {
                    nf(d.len() / ch as usize);
                    let _ = tx.send(d.to_vec());
                }, err, None)
            }
            cpal::SampleFormat::I32 => {
                let tx = tx.clone();
                let nf = note_first.clone();
                dev.build_input_stream(&sc, move |d: &[i32], _: &cpal::InputCallbackInfo| {
                    nf(d.len() / ch as usize);
                    let _ = tx.send(d.iter().map(|&s| (s >> 16) as i16).collect());
                }, err, None)
            }
            other => {
                let e = format!("unsupported sample format {:?}", other);
                let _ = ready_tx.send(Err(e.clone()));
                return Err(e);
            }
        }
        .map_err(|e| e.to_string())?;
        drop(tx);
        stream.play().map_err(|e| e.to_string())?;
        let _ = ready_tx.send(Ok(()));
        let mut frames: u64 = 0;
        let mut bytes: u64 = 0;
        loop {
            if stop_rx.try_recv().is_ok() {
                break;
            }
            match rx.recv_timeout(std::time::Duration::from_millis(50)) {
                Ok(buf) => {
                    for s in &buf {
                        file.write_all(&s.to_le_bytes()).map_err(|e| e.to_string())?;
                    }
                    frames += (buf.len() / ch as usize) as u64;
                    bytes += buf.len() as u64 * 2;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break,
            }
        }
        drop(stream);
        while let Ok(buf) = rx.try_recv() {
            for s in &buf {
                file.write_all(&s.to_le_bytes()).map_err(|e| e.to_string())?;
            }
            frames += (buf.len() / ch as usize) as u64;
            bytes += buf.len() as u64 * 2;
        }
        file.flush().map_err(|e| e.to_string())?;
        let mut f = file.into_inner().map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        wav_header(&mut f, sr, ch, bytes.min(u32::MAX as u64 - 64) as u32).map_err(|e| e.to_string())?;
        let start_host_ms = first.lock().unwrap().unwrap_or(0.0);
        Ok(Recording { path: path.to_string_lossy().into_owned(), device: dname, sample_rate: sr, channels: ch, start_host_ms, frames })
    });
    match ready_rx.recv() {
        Ok(Ok(())) => {
            *slot = Some(Recorder { stop: stop_tx, thread });
            Ok(())
        }
        Ok(Err(e)) => Err(e),
        Err(_) => Err(thread.join().map_err(|_| "audio thread failed".to_string())?.err().unwrap_or_else(|| "audio failed".into())),
    }
}

pub fn stop(state: &AudioState) -> Result<Recording, String> {
    let rec = state.rec.lock().unwrap().take().ok_or("not recording")?;
    let _ = rec.stop.send(());
    rec.thread.join().map_err(|_| "audio thread failed".to_string())?
}
