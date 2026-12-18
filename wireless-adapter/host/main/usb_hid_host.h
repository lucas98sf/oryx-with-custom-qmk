#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*usb_hid_conn_cb_t)(bool connected, const char *serial_str);

/**
 * Initialize USB Host library and HID Host driver.
 * Incoming 8-byte boot keyboard reports are pushed to report_queue.
 */
esp_err_t usb_hid_host_init(QueueHandle_t report_queue, usb_hid_conn_cb_t conn_cb);

/**
 * Send a 1-byte HID Output Report (Num/Caps/Scroll Lock LEDs) to the attached keyboard.
 * Preserves the Eco Mode indicator bit (bit 4 / Kana) used to toggle Moonlander RGB.
 */
esp_err_t usb_hid_host_set_leds(uint8_t led_mask);

/**
 * Signal Eco Mode ON/OFF to the Moonlander via USB HID LED bit 4 (Kana).
 */
esp_err_t usb_hid_host_set_eco_led(bool eco_on);

#ifdef __cplusplus
}
#endif
