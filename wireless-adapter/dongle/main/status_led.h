#pragma once

#include <stdint.h>
#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Initialize the LILYGO T-Dongle-S3 onboard APA102 RGB LED (CLK=GPIO 39, DATA=GPIO 40).
 */
esp_err_t status_led_init(void);

/**
 * Set APA102 RGB color and brightness (0..31).
 */
void status_led_set_rgb(uint8_t r, uint8_t g, uint8_t b, uint8_t brightness);

#ifdef __cplusplus
}
#endif
