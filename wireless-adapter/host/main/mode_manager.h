#pragma once

#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Load the persisted operating mode from NVS.
 * Defaults to ADAPTER_MODE_ESPNOW (0) if unset or out of range.
 */
adapter_mode_t mode_manager_load(void);

/**
 * Persist a new operating mode to NVS and immediately reboot (esp_restart).
 */
void mode_manager_switch_and_reboot(adapter_mode_t new_mode);

/**
 * Start background task monitoring the physical MENU button (active low).
 * A short press cycles: 2.4GHz -> BLE 1 -> BLE 2 -> BLE 3 -> 2.4GHz and reboots.
 */
esp_err_t mode_manager_start_button_monitor(adapter_mode_t current_mode);

#ifdef __cplusplus
}
#endif
