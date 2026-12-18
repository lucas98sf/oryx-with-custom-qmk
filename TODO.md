# Project TODO & Improvement Roadmap

Tracked future improvements for the **ZSA Moonlander Wireless Adapter (EVA-02)**, **Custom QMK Jukebox**, and **NERV Web Console**.

---

## 1. Dependency & Firmware Update Management

- **ESP-IDF Components (`wireless-adapter/*/main/idf_component.yml`):**
  - ESP-IDF v5.x uses the **ESP Component Registry** (similar to npm's `package.json` + `dependencies.lock`) for `espressif/esp32_s3_usb_otg`, `espressif/usb_host_hid`, and `espressif/esp_tinyusb`.
  - [ ] Add a helper script (or GitHub Action) to periodically check for newer component versions (`idf.py update-dependencies`) and newer ESP-IDF v5.x point releases.
  - [ ] Pin and commit `dependencies.lock` once versions are stabilized so builds are 100% reproducible across machines.
- **QMK Firmware Submodule (`qmk_firmware`):**
  - Currently updated automatically during `fetch-and-build-layout.yml`.
  - [ ] Add a pre-merge check or automated conflict-resolution test for `WAZaM/keymap.c` (preserving Layer 1 Jukebox slots `PLAY_SLOT_1..10` + `STOP_SONG` when Oryx edits adjacent rows).
- **Frontend (`jukebox/package.json`):**
  - [ ] Optionally enable GitHub Dependabot for `jukebox/package.json` (Vite) and GitHub Actions versions.

---

## 2. Wireless Adapter Enhancements (`wireless-adapter/`)

- [ ] **Dynamic GIF Storage (SPIFFS / LittleFS / Dedicated Flash Partition):** Store animated GIF frames in a separate data partition so the web app can upload new GIFs over USB/Wi-Fi without recompiling the ESP-IDF firmware.
- [ ] **Moonlander RGB Sync in Eco Mode (`Scroll Lock + E`):** Forward a custom Raw HID command from the Host ESP32 to the Moonlander to toggle Moonlander RGB LEDs off/on alongside the Host 1.3" LCD for maximum power-bank battery life.
- [ ] **BLE Slot Pairing / Clear-Bond Hotkey:** Add a hotkey (e.g. `Scroll Lock + Backspace`) to clear the active BLE slot's bond so re-pairing to a new device is effortless.
- [ ] **Dongle MAC Pairing via NVS / Web Serial:** Allow updating the paired Dongle MAC address without rebuilding `host`.

---

## 3. NERV Web Console & Oryx Pipeline (`jukebox/`)

- [ ] **Automated Oryx Polling (Optional):** Optional scheduled check or local watcher that checks `oryx.zsa.io/graphql` for a new `hashId` and prompts/triggers `fetch-and-build-layout.yml`.
- [ ] **Direct DFU Flash from `serve.ps1`:** Optionally bundle `wally-cli` or `dfu-util` so clicking Flash in `jukebox.cmd` flashes the Moonlander directly without even opening Keymapp.
- [ ] **Segmented NERV Range Sliders:** Upgrade range slider tracks with segmented EVA-style bar ticks.

---

## 4. Toolchain Exploration: Rust / Go on ESP32-S3

- [ ] **Rust (`esp-hal` / `esp-idf-svc`):**
  - **Pros:** Strong memory safety, Cargo package manager (`crates.io`) with clean dependency updates.
  - **Trade-offs:** `esp-idf-svc` wraps ESP-IDF under the hood (so compile times include both ESP-IDF CMake and Cargo, often slower than pure C); bare-metal `esp-hal` (`no_std`) compiles fast, but USB Host HID + NimBLE HOGP + ESP-NOW maturity is still catching up to Espressif's official C components.
- [ ] **Go (`TinyGo`):**
  - **Pros:** Fast builds and simple concurrency model.
  - **Trade-offs:** Limited ESP32-S3 peripheral coverage for simultaneous USB Host HID + NimBLE HID + ESP-NOW.
- **Current Recommendation:** Keep **C + ESP-IDF v5.x** with `ccache` (~20s incremental builds) and **ESP Component Registry** (`idf_component.yml`), and revisit Rust (`esp-hal` / `embassy`) if USB Host HID + BLE HOGP crates mature.

