#pragma once

#include <esp_err.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef esp_err_t (*router_send_fn_t)(const hid_kbd_report_t *report);

/**
 * Start the report router task that consumes 8-byte HID reports from report_queue,
 * intercepts Scroll Lock + 0/1/2/3 mode-switch hotkeys, and forwards all other
 * reports to the active transport (ESP-NOW or BLE).
 */
esp_err_t hotkey_router_start(QueueHandle_t report_queue,
                              adapter_mode_t current_mode,
                              router_send_fn_t send_fn);

#ifdef __cplusplus
}
#endif
