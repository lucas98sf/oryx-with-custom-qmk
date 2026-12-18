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

typedef struct {
    transport_conn_cb_t on_conn_change;
    transport_led_cb_t  on_led_update;
} transport_callbacks_t;

/* 2.4GHz ESP-NOW transport (mode == ADAPTER_MODE_ESPNOW) */
esp_err_t transport_espnow_init(const transport_callbacks_t *cbs, char mac_str_out[18]);
esp_err_t transport_espnow_send(const hid_kbd_report_t *report);
esp_err_t transport_espnow_send_mouse(const wireless_mouse_report_t *report);
esp_err_t transport_espnow_send_cmd(wireless_cmd_t cmd);

/* NimBLE HID transport (mode == ADAPTER_MODE_BLE_1..3) */
esp_err_t transport_ble_init(adapter_mode_t slot, const transport_callbacks_t *cbs, char mac_str_out[18]);
esp_err_t transport_ble_send(const hid_kbd_report_t *report);
esp_err_t transport_ble_send_mouse(const wireless_mouse_report_t *report);

#ifdef __cplusplus
}
#endif
