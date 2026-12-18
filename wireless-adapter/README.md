# Wireless ZSA Moonlander Adapter (Dual-Mode 2.4GHz ESP-NOW + BLE)

Zero-soldering ESP-IDF v5.x firmware for turning a **ZSA Moonlander** into a dual-mode wireless keyboard with **reboot-to-switch** (< 1s):

- **Mode 0 (`2.4GHz`):** Ultra-low-latency ESP-NOW link to a **LILYGO T-Dongle-S3** USB Boot Keyboard receiver (works in BIOS/UEFI/bootloaders).
- **Modes 1–3 (`BLE 1`, `BLE 2`, `BLE 3`):** Direct NimBLE HID pairing to 3 independent Bluetooth devices (each slot advertises a distinct deterministic static random MAC address and device name).

## Directory Layout

- `common/wireless_hid_proto/` — Shared 16-byte ESP-NOW packet protocol (`hid_kbd_report_t`, bidirectional LED sync) and compact 5×7 LCD font.
- `host/` — Firmware for the keyboard-side **ESP32-S3-USB-OTG** board (USB Host HID + ESP-NOW / NimBLE HID + 1.3" ST7789 status UI + MENU button / hotkey mode switcher).
- `dongle/` — Firmware for the PC-side **LILYGO T-Dongle-S3** receiver (ESP-NOW RX + TinyUSB Boot Keyboard HID + APA102 RGB LED + 0.96" ST7735 status LCD).

## Physical Wiring

```text
Power Bank -> ESP32-S3-USB-OTG (USB-A Male)
           -> ESP32-S3-USB-OTG (USB-A Female)
           -> 10cm USB-A to USB-C Data Cable
           -> ZSA Moonlander (Left Half) <-> 4-pole TRRS <-> (Right Half)
```

> **Important:** Keep the slide **Battery Switch** on the `ESP32-S3-USB-OTG` set to **OFF** permanently when powering from a power bank via the USB-A Male port.

## Build & Flash (ESP-IDF v5.1+)

Install ESP-IDF v5.x (via the VS Code ESP-IDF Extension or the [ESP-IDF Windows Installer](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/get-started/windows-setup.html)), then open an **ESP-IDF Terminal**.

### 1. Flash the PC Dongle First (`LILYGO T-Dongle-S3`)

Flashing the dongle first lets you read its Wi-Fi MAC address from the LCD or serial monitor for unicast pairing.

1. Hold the dongle's `BOOT` button while plugging it into a PC USB-A port (if not auto-detected).
2. Build and flash:
   ```bash
   cd wireless-adapter/dongle
   idf.py set-target esp32s3
   idf.py build flash monitor
   ```
3. Note the `DONGLE MAC: XX:XX:XX:XX:XX:XX` printed on the serial monitor (and shown on the 0.96" LCD).

### 2. Configure & Flash the Keyboard Host (`ESP32-S3-USB-OTG`)

1. Connect the PC to the board's **USB-C debug/UART** port (keep the Battery Switch **OFF**).
2. Configure the Dongle MAC address:
   ```bash
   cd wireless-adapter/host
   idf.py set-target esp32s3
   idf.py menuconfig
   ```
   Navigate to **Moonlander Wireless Host Configuration → PC Dongle MAC address** and enter the dongle MAC from Step 1 (leaving `FF:FF:FF:FF:FF:FF` works in broadcast mode for quick testing, but unicast is recommended for lowest latency).
3. Build and flash:
   ```bash
   idf.py build flash monitor
   ```

### 3. (Optional) Lock Dongle to Your Host MAC

In `wireless-adapter/dongle`, run `idf.py menuconfig` → **Moonlander Wireless Dongle Configuration → Allowed Host Board MAC** and enter the Host's Wi-Fi STA MAC (printed on boot and shown on the Host's 1.3" LCD in 2.4GHz mode).

## Switching Modes

You can switch modes at any time via either method (writes new mode to NVS and reboots in < 1 second):

- **Physical Button:** Press the `MENU` button (`GPIO 14`) on the `ESP32-S3-USB-OTG` to cycle `2.4GHz → BLE 1 → BLE 2 → BLE 3 → 2.4GHz`.
- **Keyboard Hotkey:** Hold `Scroll Lock` and press:
  - `0` → **2.4GHz ESP-NOW**
  - `1` → **BLE Slot 1** (`Moonlander BLE 1`)
  - `2` → **BLE Slot 2** (`Moonlander BLE 2`)
  - `3` → **BLE Slot 3** (`Moonlander BLE 3`)

## ZSA Moonlander / Oryx Notes

- Map `Scroll Lock` (`KC_SCRL`) on a secondary layer if you want to use hotkey switching.
- Dim or disable Moonlander RGB LEDs to stay comfortably below the **500mA** USB host current limit and extend power bank runtime.
- The Host firmware automatically requests **USB Boot Protocol** (`SET_PROTOCOL(BOOT)`), so it works reliably even if NKRO is enabled in your QMK keymap.
