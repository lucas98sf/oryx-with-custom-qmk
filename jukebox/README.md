# Moonlander MIDI & MP3 Jukebox + 10 Persistent Key Slots

Play `.mid` / `.midi` or `.mp3` / `.wav` / `.ogg` songs on your ZSA Moonlander's speaker over USB Raw HID (without breaking ZSA Keymapp or Oryx Live Training), **crop songs visually**, save up to **10 songs permanently into internal STM32 Flash** on dedicated Layer 1 keys (`MO(1) + 1..9, 0`), or export QMK `SONG(...)` C arrays.

## 1. Launch the Jukebox on Your PC
1. Double-click `jukebox\jukebox.cmd` (uses built-in Windows PowerShell — no Python, Node, or admin privileges required) to open `http://localhost:8765/`.
   - **Chrome / Edge:** WebHID works out of the box.
   - **Brave:** Enable WebHID once at `brave://settings/content/hidDevices`, then reload.
2. Click **Connect Moonlander (WebHID)** and pick **Moonlander Mark I** (`Usage Page 0xFF60`, `Usage 0x61`).

## 2. Converting `.mp3` / `.wav` -> `.mid`
- Drop any `.mp3`, `.wav`, `.ogg`, or `.m4a` file onto the dropzone:
  - **Spotify Basic Pitch AI (Neural CDN):** Best for piano covers, synths, guitars, and vocals. Adjusting **Onset Threshold**, **Confidence**, or **Min Note Length** updates the extracted MIDI live without re-running the model.
  - **Offline YIN Pitch Tracker:** Pure-JS fundamental pitch tracker for solo melodies/vocals or offline use.
  - Click **Download .mid** anytime to save the full transcribed Standard MIDI File.

## 3. Cropping Songs Before Saving
- Drag the **green Start (`S`)** and **amber End (`E`)** handles directly on the piano roll (or use the `Crop Start` / `Crop End` sliders, `Start = Playhead`, `End = Playhead`, and **Fit to Slot (252)** buttons).
- All playback (`Preview Cropped on PC`, `Upload & Play in RAM`, `Live Stream Cropped`), `Export Cropped .mid`, `SONG(...)` C export, and Flash slot saves use your cropped window.

## 4. Saving Songs Permanently to Layer 1 Keys (`MO(1) + 1..9, 0`)
- Under **4. Persistent Moonlander Key Slots**, click **Save Crop** (or **Overwrite**) on **Slot 1–10**:
  - Writes up to **252 notes + tempo + loop flag + 7-char title** directly to the top 10 KB of the Moonlander's internal STM32F303 Flash (survives unplugging and PC reboots — no reflashing needed when swapping songs!).
  - On the keyboard, hold `MO(1)`: keys `1`–`9` and `0` glow **EVA green** for saved slots and **purple** for empty slots.
  - Press `MO(1) + 1..9, 0` to play that saved slot; press the same key again (or `PLAY_EVANGELION`) to stop.
