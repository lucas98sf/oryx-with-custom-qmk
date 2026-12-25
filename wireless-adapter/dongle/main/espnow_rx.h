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
typedef void (*espnow_rawhid_cb_t)(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

/**
 * Initialize Wi-Fi STA (no AP connection) and ESP-NOW receiver.
 * Valid incoming keyboard/mouse/consumer reports are pushed to report_queue.
 * Writes the Dongle's Wi-Fi STA MAC string to mac_str_out (for pairing).
 */
esp_err_t espnow_rx_init(QueueHandle_t report_queue,
                         espnow_cmd_cb_t cmd_cb,
                         espnow_rawhid_cb_t rawhid_cb,
                         char mac_str_out[18]);

/**
 * Send a 1-byte LED status update (Num/Caps/Scroll Lock) back to the last-seen Host board.
 */
esp_err_t espnow_rx_send_leds(uint8_t led_mask);

/**
 * Send a 32-byte Raw HID packet back to the Host board.
 */
esp_err_t espnow_rx_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

/**
 * Send a keepalive heartbeat to the Host board (drives RSSI updates on Host LCD).
 */
esp_err_t espnow_rx_send_heartbeat(void);

/**
 * Get/set paired Host MAC filter persisted in NVS ("adapter"/"peer_mac").
 */
void      espnow_rx_get_peer_mac(char mac_str_out[18]);
esp_err_t espnow_rx_set_peer_mac(const char *mac_str);
bool      espnow_rx_is_encrypted(void);
esp_err_t espnow_rx_set_key(const char *hex32_or_off);
int64_t   espnow_rx_get_last_rx_us(void);
uint8_t   espnow_rx_get_channel(void);
esp_err_t espnow_rx_set_channel(uint8_t ch);
int8_t    espnow_rx_get_rssi(void);
uint32_t  espnow_rx_get_dup_count(void);

#ifdef __cplusplus
}
#endif
