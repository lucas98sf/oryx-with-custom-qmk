# Project TODO & Improvement Roadmap

Tracked future improvements for the **ZSA Moonlander Wireless Adapter (EVA-02)**, **Custom QMK Jukebox**, and **NERV Web Console**.

---

## 1. Dependency & Firmware Update Management

- **ESP-IDF Components (`wireless-adapter/*/main/idf_component.yml`):**
  - ESP-IDF v5.x uses the **ESP Component Registry** (similar to npm's `package.json` + `dependencies.lock`) for `espressif/esp32_s3_usb_otg`, `espressif/usb_host_hid`, and `espressif/esp_tinyusb`.
  - [ ] Add a helper script (or GitHub Action) to periodically check for newer component versions (`idf.py update-dependencies`) and newer ESP-IDF v5.x point releases.
  - [x] Pin and commit `dependencies.lock` once versions are stabilized so builds are 100% reproducible across machines (`espressif/usb_host_hid` upgraded to `^1.3.0`).
- **QMK Firmware Submodule (`qmk_firmware`):**
  - Currently updated automatically during `fetch-and-build-layout.yml`.
  - [x] Add a post-merge guard in `fetch-and-build-layout.yml` verifying `PLAY_SLOT_1..10`, `STOP_SONG`, `JUKEBOX_CMD_SLOT_READ`, `led_update_user` in `WAZaM/keymap.c` and `LDFLAGS += -Wl,--wrap=raw_hid_receive` in `WAZaM/rules.mk`.
- **Frontend (`jukebox/package.json`):**
  - [x] Enable GitHub Dependabot (`.github/dependabot.yml`) for `jukebox/package.json` (Vite) and GitHub Actions versions.

---

## 2. Wireless Adapter Enhancements (`wireless-adapter/`)

- [x] **Dynamic GIF Storage (Dedicated `gif_data` Flash Partition):** 1.5 MB `gif_data` partition (`0x1D0000`) memory-mapped via `esp_partition_mmap` on both Host and Dongle, uploaded live over Web Serial (`ZGIF` + CRC-32) without recompiling.
- [x] **Moonlander RGB Sync in Eco Mode (`Scroll Lock + E`):** Host signals Eco Mode to the Moonlander via USB HID LED bit 4 (Kana) and `WAZaM/keymap.c` disables/enables RGB matrix cleanly via `led_update_user`.
- [x] **Auto-Eco Idle Sleep Timer:** NVS-configurable idle sleep timer (`SET_AUTO_ECO <sec>`, default `300s`) that powers down Host LCD + Moonlander RGB after inactivity and wakes instantly on any keypress/mouse/consumer input.
- [x] **Media / Consumer Control Keys over Wireless:** QMK Shared EP Report ID `0x03` forwarded over both ESP-NOW (`WIRELESS_PKT_CONSUMER_REPORT`) and NimBLE HOGP (Report ID `3`).
- [x] **RSSI Indicator on Host Bottom NERV HUD:** Displays live `RF:-52` (green `>= -65 dBm`, amber otherwise) driven by 3s Dongle heartbeats.
- [x] **Wireless Jukebox (32-byte Raw HID Tunnel over ESP-NOW):** Dedicated Host USB Host client claims Moonlander Raw HID `IFACE 1` (`EP IN 0x83`/`OUT 0x04`) and tunnels bidirectionally to Dongle TinyUSB Raw HID (`Usage Page 0xFF60`).
- [x] **BLE Slot Pairing / Clear-Bond Hotkey:** `Scroll Lock + Backspace` (or `CLEAR_BONDS` over Web Serial) clears the NimBLE bond store and restarts advertising.
- [x] **Dongle/Host MAC Pairing via NVS / Web Serial:** Update paired MAC addresses live via `SET_PEER <mac>` over Web Serial (`jukebox/` Tab 02) with NVS persistence.

---

## 3. NERV Web Console & Oryx Pipeline (`jukebox/`)

- [ ] **Automated Oryx Polling (Optional):** Optional scheduled check or local watcher that checks `oryx.zsa.io/graphql` for a new `hashId` and prompts/triggers `fetch-and-build-layout.yml`.
- [x] **Direct WebUSB STM32 DfuSe Flashing in NERV Studio (`jukebox/`):** Flashes `.bin` files directly from Tab 03 using un-inverted DFU 1.1 CRC-32 suffix stripping and 2 KB page-erase to preserve top 10 KB Jukebox song slots (`0x0803D800–0x0803FFFF`).
- [x] **Segmented NERV Range Sliders:** Upgraded range slider tracks in `nerv.css` with segmented EVA-style bar ticks.

---

## 4. Toolchain Exploration: Rust / Go on ESP32-S3

- [ ] **Rust (`esp-hal` / `esp-idf-svc`):**
  - **Pros:** Strong memory safety, Cargo package manager (`crates.io`) with clean dependency updates.
  - **Trade-offs:** `esp-idf-svc` wraps ESP-IDF under the hood (so compile times include both ESP-IDF CMake and Cargo, often slower than pure C); bare-metal `esp-hal` (`no_std`) compiles fast, but USB Host HID + NimBLE HOGP + ESP-NOW maturity is still catching up to Espressif's official C components.
- [ ] **Go (`TinyGo`):**
  - **Pros:** Fast builds and simple concurrency model.
  - **Trade-offs:** Limited ESP32-S3 peripheral coverage for simultaneous USB Host HID + NimBLE HID + ESP-NOW.
- **Current Recommendation:** Keep **C + ESP-IDF v5.x** with `ccache` (~20s incremental builds) and **ESP Component Registry** (`idf_component.yml`), and revisit Rust (`esp-hal` / `embassy`) if USB Host HID + BLE HOGP crates mature.

