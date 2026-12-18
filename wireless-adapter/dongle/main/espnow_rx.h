#pragma once

#include <esp_err.h>
#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*espnow_cmd_cb_t)(wireless_cmd_t cmd);

/**
 * Initialize Wi-Fi STA (no AP connection) and ESP-NOW receiver.
 * Valid incoming 8-byte keyboard reports are pushed to report_queue.
 * Writes the Dongle's Wi-Fi STA MAC string to mac_str_out (for pairing).
 */
esp_err_t espnow_rx_init(QueueHandle_t report_queue, espnow_cmd_cb_t cmd_cb, char mac_str_out[18]);

/**
 * Send a 1-byte LED status update (Num/Caps/Scroll Lock) back to the last-seen Host board.
 */
esp_err_t espnow_rx_send_leds(uint8_t led_mask);

#ifdef __cplusplus
}
#endif
