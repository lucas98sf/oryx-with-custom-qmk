#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*usb_dev_led_cb_t)(uint8_t led_mask);

/**
 * Initialize TinyUSB as a standard Boot Protocol USB HID Keyboard (BIOS/UEFI compatible).
 */
esp_err_t usb_hid_device_init(usb_dev_led_cb_t led_cb);

/**
 * Forward an 8-byte boot keyboard HID report to the PC.
 */
esp_err_t usb_hid_device_send_kbd(const hid_kbd_report_t *report);

/**
 * Forward a 5-byte mouse HID report (buttons, X, Y, wheel, pan) to the PC.
 */
esp_err_t usb_hid_device_send_mouse(const wireless_mouse_report_t *report);

bool usb_hid_device_is_mounted(void);

#ifdef __cplusplus
}
#endif
