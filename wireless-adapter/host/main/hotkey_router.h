#pragma once

#include <stdint.h>
#include <esp_err.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef esp_err_t (*router_send_fn_t)(const hid_kbd_report_t *report);
typedef esp_err_t (*router_send_mouse_fn_t)(const wireless_mouse_report_t *report);
typedef esp_err_t (*router_send_consumer_fn_t)(uint16_t usage);

/**
 * Start the report router task that consumes hid_input_evt_t (keyboard + mouse + consumer)
 * from report_queue, intercepts Scroll Lock hotkeys, manages Auto-Eco idle sleep, and
 * forwards all other reports to the active transport (ESP-NOW or BLE).
 */
esp_err_t hotkey_router_start(QueueHandle_t report_queue,
                              adapter_mode_t current_mode,
                              router_send_fn_t send_kbd_fn,
                              router_send_mouse_fn_t send_mouse_fn,
                              router_send_consumer_fn_t send_consumer_fn);

/**
 * Get/set Auto-Eco idle sleep timeout in seconds (0 = disabled). Persisted in NVS.
 */
uint32_t  hotkey_router_get_auto_eco_sec(void);
esp_err_t hotkey_router_set_auto_eco_sec(uint32_t timeout_sec);

#ifdef __cplusplus
}
#endif
