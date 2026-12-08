# Moonlander MIDI & MP3 Jukebox + Persistent Key Slots

Play `.mid` / `.midi` or `.mp3` / `.wav` / `.ogg` songs on your ZSA Moonlander's speaker over USB Raw HID (without breaking ZSA Keymapp or Oryx Live Training), save up to **4 songs permanently into internal STM32 Flash** on dedicated Layer 1 keys (`MO(1) + 1..4`), or export QMK `SONG(...)` C arrays.

## 1. Launch the Jukebox on Your PC
1. Double-click `jukebox\jukebox.cmd` (uses built-in Windows PowerShell — no Python, Node, or admin privileges required) to open `http://localhost:8765/`.
   - **Chrome / Edge:** WebHID works out of the box.
   - **Brave:** Enable WebHID once at `brave://settings/content/hidDevices`, then reload.
2. Click **Connect Moonlander (WebHID)** and pick **Moonlander Mark I** (`Usage Page 0xFF60`, `Usage 0x61`).

## 2. Converting `.mp3` / `.wav` -> `.mid`
- Drop any `.mp3`, `.wav`, `.ogg`, or `.m4a` file onto the dropzone:
  - **Spotify Basic Pitch AI (Neural CDN):** Best for piano covers, synths, guitars, and vocals. After the initial scan, dragging **Onset Threshold**, **Confidence**, or **Min Note Length** updates the extracted MIDI live without re-running the neural model.
  - **Offline YIN Pitch Tracker:** Pure-JS fundamental pitch tracker for solo melodies/vocals or offline use.
  - Click **Download .mid** anytime to save the converted Standard MIDI File to disk.

## 3. Saving Songs Permanently to Layer 1 Keys (`MO(1) + 1..4`)
- Under **4. Persistent Moonlander Key Slots**, click **Save Song** (or **Overwrite**) on **Slot 1–4**:
  - Writes up to **252 notes + tempo + loop flag + 7-char title** directly to the top 4 KB of the Moonlander's internal STM32F303 Flash (survives unplugging and PC reboots — no reflashing needed when swapping songs!).
  - On the keyboard, hold `MO(1)`: keys `1`–`4` glow **EVA green** for occupied slots and **purple** for empty slots.
  - Press `MO(1) + 1..4` to play that saved slot; press the same key again (or `PLAY_EVANGELION`) to stop.
