#pragma once

#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Start TinyUSB CDC ACM line-based control console for Web Serial pairing
 * and dynamic ZGIF uploads to the Dongle's `gif_data` partition.
 */
esp_err_t serial_console_start(const char *own_mac);

#ifdef __cplusplus
}
#endif
