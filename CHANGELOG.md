# Changelog

## SA01 (snapshot-alpha-01)
The first beta snapshot, for firmware 5.52.

**Ghost OS**
- Ghost menu (REMAIN + SUB PAD): Plugins and Settings. VALUE moves and selects on every page;
  ISOLATOR / DJFX LOOPER / MFX do up / select / down (held: repeat); SHIFT + up / down jumps to
  the first / last row; EXIT or EFX 1 goes back. Only the buttons that do something are lit.
- Each plugin has a page: version, state (running, or stopped with the reason), Open (or Reboot),
  Settings, Help. Clear data is the last row of its settings.
- Settings: boot animation (None / Ghost / Roland), force exit time, Companion app link and
  developer mode, version.
- Plugin logs are written to the SD card (`/GHOST/plugins/<plugin>/log.txt`, and `log-prev.txt`
  for the boot before).
- Safe mode: hold REMAIN + SUB PAD while powering on.

**Plugins**: Studio 1.2, Orbit 2.0, Chords 2.6, Garden 2.4, Cassette 0.5, Pad Rush 0.4.

**Companion app 0.1**
- Screen: live view (5-30 FPS), freeze, screenshots, GIF / MP4 recording with the SP's sound, a
  borderless capture window for streaming.
- Plugins: settings, files, backups (.zip). In developer mode: change settings, open or reboot a
  plugin, restore a backup, clear data, the whole SD card, the device logs.
