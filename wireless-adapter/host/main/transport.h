#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*transport_conn_cb_t)(bool connected);
typedef void (*transport_led_cb_t)(uint8_t led_mask);
typedef void (*transport_rssi_cb_t)(int8_t rssi_dbm);
typedef void (*transport_raw_hid_cb_t)(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

typedef struct {
    transport_conn_cb_t    on_conn_change;
    transport_led_cb_t     on_led_update;
    transport_rssi_cb_t    on_rssi_update;
    transport_raw_hid_cb_t on_raw_hid_rx;
} transport_callbacks_t;

/* 2.4GHz ESP-NOW transport (mode == ADAPTER_MODE_ESPNOW) */
esp_err_t transport_espnow_init(const transport_callbacks_t *cbs, char mac_str_out[18]);
esp_err_t transport_espnow_send(const hid_kbd_report_t *report);
esp_err_t transport_espnow_send_mouse(const wireless_mouse_report_t *report);
esp_err_t transport_espnow_send_consumer(uint16_t usage);
esp_err_t transport_espnow_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);
esp_err_t transport_espnow_send_cmd(wireless_cmd_t cmd);
esp_err_t transport_espnow_send_heartbeat(void);
uint8_t   transport_espnow_get_channel(void);
esp_err_t transport_espnow_set_channel(uint8_t ch);
int8_t    transport_espnow_get_rssi(void);
void      transport_espnow_set_idle_ps(bool idle);
void      transport_espnow_get_peer_mac(char mac_str_out[18]);
esp_err_t transport_espnow_set_peer_mac(const char *mac_str);
bool      transport_espnow_is_encrypted(void);
esp_err_t transport_espnow_set_key(const char *hex32_or_off);

/* NimBLE HID transport (mode == ADAPTER_MODE_BLE_1..3) */
esp_err_t transport_ble_init(adapter_mode_t slot, const transport_callbacks_t *cbs, char mac_str_out[18]);
esp_err_t transport_ble_send(const hid_kbd_report_t *report);
esp_err_t transport_ble_send_mouse(const wireless_mouse_report_t *report);
esp_err_t transport_ble_send_consumer(uint16_t usage);
esp_err_t transport_ble_clear_bonds(void);
void      transport_ble_set_idle(bool idle);

#ifdef __cplusplus
}
#endif
