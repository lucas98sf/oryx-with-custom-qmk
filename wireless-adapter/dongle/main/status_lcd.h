#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Initialize the LILYGO T-Dongle-S3 0.96" ST7735 80x160 LCD (landscape 160x80).
 */
esp_err_t status_lcd_init(const char *dongle_mac);

/**
 * Update displayed link and Caps Lock status (thread-safe).
 */
void status_lcd_update(bool usb_mounted, bool link_active, uint8_t led_mask);

/**
 * Flip Dongle portrait orientation 180 degrees (0 <-> 180) and persist in NVS.
 */
void status_lcd_flip_180(void);

/**
 * Dynamic GIF partition (`gif_data`) control. Always pause before flash writes.
 */
void status_lcd_pause_gif(void);
void status_lcd_reload_gif(void);
bool status_lcd_has_custom_gif(void);

#ifdef __cplusplus
}
#endif
