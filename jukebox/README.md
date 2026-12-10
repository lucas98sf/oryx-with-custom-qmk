# Moonlander MIDI & MP3 Jukebox + 10 Persistent Key Slots

Play `.mid` / `.midi` or `.mp3` / `.wav` / `.ogg` songs on your ZSA Moonlander's speaker over USB Raw HID (without breaking ZSA Keymapp or Oryx Live Training), **crop songs visually**, save up to **10 songs permanently into internal STM32 Flash** on dedicated Layer 1 keys (`MO(1) + 1..9, 0`), **swap slots** via drag-and-drop or click, or export QMK `SONG(...)` C arrays.

## 1. Launch the Jukebox (Web / Installable Desktop App)
- **Hosted on GitHub Pages (recommended — no script to run):** Open `https://lucas98sf.github.io/oryx-with-custom-qmk/` in Chrome/Edge (or Brave with `brave://settings/content/hidDevices` enabled).
  - Click the **Install** icon in Chrome/Edge's address bar (or menu → **Cast, save, and share → Install page as app**) to pin it as a standalone desktop app; it auto-updates on `git push` and works offline after the first load.
- **Local fallback:** Double-click `jukebox\jukebox.cmd` (uses built-in Windows PowerShell — no Python, Node, or admin privileges required) to open `http://localhost:8765/`.
- Click **Connect Moonlander (WebHID)** and pick **Moonlander Mark I** (`Usage Page 0xFF60`, `Usage 0x61`).

## 2. Converting `.mp3` / `.wav` -> `.mid`
- Drop any `.mp3`, `.wav`, `.ogg`, or `.m4a` file onto the dropzone:
  - **Spotify Basic Pitch AI (Neural CDN):** Best for piano covers, synths, guitars, and vocals. Adjusting **Onset Threshold**, **Confidence**, or **Min Note Length** updates the extracted MIDI live without re-running the model.
  - **Offline YIN Pitch Tracker:** Pure-JS fundamental pitch tracker for solo melodies/vocals or offline use.
  - Click **Download .mid** anytime to save the full transcribed Standard MIDI File.

## 3. Cropping Songs Before Saving
- Drag the **green Start (`S`)** and **amber End (`E`)** handles directly on the piano roll (or use `Crop Start` / `Crop End`, `Start = Playhead`, `End = Playhead`, and **Fit to Slot (252)**).
- Press `Space` anytime to toggle PC preview playback of your cropped window.

## 4. Persistent Layer 1 Key Slots (`MO(1) + 1..9, 0`) & Stop Key
- **Save:** Edit the 7-character **Flash Label** if desired and click **Save** (or **Overwrite**) on **Slot 1–10**.
- **Swap / Reorder:** Drag any saved slot card onto another slot (or click **Swap** → **Swap Here**) to swap them directly in Moonlander Flash.
- **Backup / Restore (`.json`):** Click **Export Backup** to read all saved slots straight from Moonlander Flash into a lossless `.json` file (requires v5 firmware), and **Import Backup** to restore them after any firmware flash or full chip erase.
- **Play / Stop on Keyboard:**
  - Hold `MO(1)`: saved slots `1`–`9`, `0` glow **EVA green**, empty slots glow **purple**, and the dedicated **Stop** key (`MO(1) + top-right Backspace`) glows **soft red**.
  - Press `MO(1) + 1..9, 0` to play a slot (or press the same slot again to stop).
  - Press `MO(1) + top-right Backspace` (`STOP_SONG`) anytime to immediately stop any playing slot, RAM song, or USB stream.
