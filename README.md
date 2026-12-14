# Ghost OS snapshots

Beta builds of **Ghost OS** for the Roland SP-404MKII: a layer added to the official firmware
that runs plugins (instruments, games, generative tools) on the SP's own screen, pads and sound.
Ghost OS is an independent project, not made, endorsed or supported by Roland.

**Patcher: https://azzerial.github.io/ghost-os-snapshots/**

This repository holds what beta testers need:

| | |
|---|---|
| [`patcher/`](patcher) | the web page that builds your firmware (published on GitHub Pages) |
| [`companion-app/`](companion-app) | the desktop app: the SP's screen on your computer, plugin settings and files |
| [Releases](../../releases) | the Companion app for macOS, Windows and Linux, one release per snapshot |
| [`CHANGELOG.md`](CHANGELOG.md) | what changed in each snapshot |
| [`TESTING.md`](TESTING.md) | what to try, and what we most need to hear about |

## Before you start
- This is a beta. Installing it may void your warranty, and you use it at your own risk.
- Only firmware **5.52** works. The patcher checks your file and refuses anything else.
- Keep Roland's official system update at hand: installing it the usual way gives you the stock
  SP-404MKII back.
- Back up your SD card (projects, samples) before you try a snapshot.

## Install
1. Download Roland's official SP-404MKII system update 5.52 and unzip it. You need its
   `SP404MKII_APP1.bin`.
2. Open the [patcher](https://azzerial.github.io/ghost-os-snapshots/), pick your plugins, drop
   your `SP404MKII_APP1.bin` and build. Your file never leaves your computer: everything runs in
   the browser.
3. Copy the downloaded `SP404MKII_APP1.bin` (keep that name) to the top of an SD card, then update
   the SP the usual way: with the SP off, insert the card, hold **SHIFT**, power on, press
   **VALUE**.
4. After the update, power the SP off and on. **REMAIN + SUB PAD** opens the Ghost menu.

Safe mode: hold **REMAIN + SUB PAD** while powering on. Ghost OS starts with every plugin off.

To go back: install Roland's untouched `SP404MKII_APP1.bin` the same way.

## Companion app
Download it from the [patcher page](https://azzerial.github.io/ghost-os-snapshots/#apps) or the
[Releases](../../releases). Connect the SP-404MKII with USB.

The beta app is not signed:
- **macOS**: if it "can't be opened" or "is damaged", open it once from System Settings >
  Privacy & Security > Open Anyway, or run
  `xattr -dr com.apple.quarantine "/Applications/Ghost Companion.app"`.
- **Windows**: "Windows protected your PC": More info > Run anyway.
- **Linux**: your user needs the serial ports: `sudo usermod -aG dialout $USER`, then log out and
  in again.

## Feedback
[Open an issue](../../issues/new/choose): a bug report (with the snapshot version shown in the
Ghost menu, the steps, and a log if you can) or an idea. For a log: turn on Ghost menu > Settings >
Companion app > Developer mode, then save it from the app's Logs tab, or download the plugin's
`log.txt` from its page in the app.

## Rights
No license has been chosen yet: all rights reserved. You may use the patcher and the app to try
Ghost OS on your own SP-404MKII. SP-404MKII and Roland are trademarks of Roland Corporation.
