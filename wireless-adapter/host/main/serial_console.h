#pragma once

#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Start UART0 (115200) line-based control console for Web Serial pairing,
 * Auto-Eco configuration, BLE bond clearing, and dynamic ZGIF uploads.
 */
esp_err_t serial_console_start(adapter_mode_t mode, const char *own_mac);

#ifdef __cplusplus
}
#endif
