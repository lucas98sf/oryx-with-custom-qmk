# Moonlander MIDI Jukebox & QMK Song Exporter

Play any `.mid` / `.midi` file on your ZSA Moonlander's speaker over USB Raw HID (without breaking ZSA Keymapp or Oryx Live Training), preview chiptune arrangements on your PC speaker, or export ready-to-paste QMK `SONG(...)` C arrays.

## 1. One-Time Firmware Flash
1. Push the updated `WAZaM/rules.mk` and `WAZaM/keymap.c` to GitHub and run the **Fetch and build layout** workflow in GitHub Actions.
2. Download the built `.bin` artifact and flash your Moonlander with **Keymapp** or **Wally**.
   - Incoming Raw HID packets starting with `0xAE 0x56` are handled by the jukebox in `WAZaM/keymap.c`.
   - All other Raw HID packets pass straight through to ZSA's `__real_raw_hid_receive`, so Oryx Live Training and Keymapp continue to work normally.
   - Pressing your `PLAY_EVANGELION` key stops any active USB song immediately (and plays the Evangelion intro when idle).

## 2. Launch the Jukebox on Your PC
Chromium browsers require `http://localhost` (a Secure Context) for WebHID device permissions:

1. Double-click `jukebox\jukebox.cmd` (uses built-in Windows PowerShell — no Python, Node, or admin privileges required).
2. Your browser will open `http://localhost:8765/`.
   - **Chrome / Edge:** WebHID works out of the box.
   - **Brave:** Enable WebHID once at `brave://settings/content/hidDevices` ("Sites can ask to connect to HID devices"), then reload the page.
3. Click **Connect Moonlander (WebHID)** and select your Moonlander (`Usage Page 0xFF60`, `Usage 0x61`). The badge will turn green (`Moonlander Ready (v1, 512-note RAM)`).

## 3. Playing & Exporting Songs
- **Drop any `.mid` file** (or click **Load Evangelion Intro Demo**):
  - Percussion (Channel 10) is filtered out automatically and the best melody track is auto-selected; click tracks in the list to solo or combine them.
  - Switch between **Skyline (Highest Active Note)**, **Top Note Onsets Only**, or **Chiptune Chord Arpeggio** and adjust octave/speed/repeated-note articulation.
- **Upload & Play on Moonlander (<= 512 notes):** Uploads the melody into the Moonlander's SRAM and plays it autonomously using QMK's hardware timer (zero browser-tab timer jitter).
- **Live Stream to Moonlander (Full Song):** Streams notes of unlimited length in real time from the browser; click anywhere on the piano-roll timeline to scrub.
- **Export QMK `SONG(...)` C Code:** Copy or download the generated `float my_song[][2] = SONG(...);` snippet to bake favorite melodies permanently into `WAZaM/keymap.c`.
