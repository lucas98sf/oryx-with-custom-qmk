#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*battery_power_cb_t)(bool usb_powered, uint8_t bat_pct, int bat_mv, int usb_mv);

/**
 * Start background ADC1 power monitor on ESP32-S3-USB-OTG:
 *  - GPIO 1 (ADC1_CH0): USB VBUS divider (x3.7)
 *  - GPIO 2 (ADC1_CH1): Battery voltage divider (x2.0)
 * Note: Reads ADC1 directly instead of Espressif BSP's bsp_voltage_battery_get()
 * which erroneously reads ADC_CHANNEL_5 (GPIO 6, LCD SCLK).
 */
esp_err_t battery_monitor_start(battery_power_cb_t cb);

/**
 * Retrieve the latest sampled power state (thread-safe).
 */
void battery_monitor_get(bool *usb_powered, uint8_t *bat_pct, int *bat_mv, int *usb_mv);

#ifdef __cplusplus
}
#endif
