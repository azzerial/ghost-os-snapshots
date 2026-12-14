# Ghost Companion

The desktop app for Ghost OS on the SP-404MKII (Tauri 2: Rust + React), over the SP's own USB
connection. Installers: the repository's [Releases](../../../releases). By default it only reads
from the device; with **Developer mode** on (Ghost menu > Settings > Companion app) it can also
change plugin settings, clear a plugin's data and change files on the SD card.

| Tab | What it does |
|---|---|
| **Screen** | the SP's screen live (5-30 FPS), your own colours, Freeze, Screenshot (PNG), GIF / MP4 recording (with the SP's USB sound if you tick *Record sound*), and a borderless capture window for OBS / Discord / Zoom |
| **Plugins** | the plugins on the device; each plugin's settings and folder on the card (`/GHOST/plugins/<name>`): browse, download, **Backup files…** (.zip), **Backup all plugins…**. In developer mode: **Open on device**, **Reboot**, **Restore backup…**, **Clear data**, its log |
| **Files**, **Logs** | developer mode only: the whole SD card; the device's log as it happens |

The status badge: Disconnected (no SP on USB) · Connected (the SP is there but Ghost OS doesn't
answer: stock firmware, or Link is off in the Ghost menu) · Streaming.

## Build it yourself

```sh
cd companion-app
npm install
npm run tauri dev       # the first run compiles the Rust side (a few minutes)
npm run tauri build     # installers in src-tauri/target/release/bundle/
```

Needs Rust (rustup) and Node 18 or later; on macOS the Xcode command line tools; on Linux the
WebKitGTK, ALSA and udev development packages. Without a device: `GHOST_FAKE=1 npm run tauri dev`.

**Sound**: macOS asks for microphone access the first time. The SP-404MKII must be the selected
input, or left on *auto*.
