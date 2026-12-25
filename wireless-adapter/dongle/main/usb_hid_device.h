#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*usb_dev_led_cb_t)(uint8_t led_mask);
typedef void (*usb_dev_rawhid_cb_t)(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

/**
 * Initialize TinyUSB as a composite USB device:
 *  - ITF 0: Boot Protocol Keyboard (BIOS/UEFI compatible)
 *  - ITF 1: Composite Mouse (ID 1) + Consumer Control (ID 2)
 *  - ITF 2: 32-byte Raw HID (QMK Usage Page 0xFF60 / Usage 0x61)
 *  - ITF 3-4: CDC ACM serial console
 */
esp_err_t usb_hid_device_init(usb_dev_led_cb_t led_cb, usb_dev_rawhid_cb_t rawhid_cb);

/**
 * Forward an 8-byte boot keyboard HID report to the PC.
 */
esp_err_t usb_hid_device_send_kbd(const hid_kbd_report_t *report);

/**
 * Forward a 5-byte mouse HID report (buttons, X, Y, wheel, pan) to the PC.
 */
esp_err_t usb_hid_device_send_mouse(const wireless_mouse_report_t *report);

/**
 * Forward a 16-bit Consumer Control usage ID to the PC.
 */
esp_err_t usb_hid_device_send_consumer(uint16_t usage);

/**
 * Forward a 32-byte Raw HID IN report to the PC (for WebHID Jukebox).
 */
esp_err_t usb_hid_device_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

bool      usb_hid_device_is_mounted(void);
bool      usb_hid_device_is_suspended(void);
bool      usb_hid_device_is_bios_mode(void);
esp_err_t usb_hid_device_set_bios_mode(bool bios_mode);

#ifdef __cplusplus
}
#endif
