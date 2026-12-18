#pragma once

#include <stdbool.h>
#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Initialize the onboard 1.3" ST7789 240x240 LCD on ESP32-S3-USB-OTG.
 */
esp_err_t lcd_ui_init(void);

/**
 * Update the displayed status (thread-safe, redraws only when state changes).
 */
void lcd_ui_set_mode(adapter_mode_t mode, const char *mac_str);
void lcd_ui_set_radio_connected(bool connected);
void lcd_ui_set_usb_connected(bool connected, const char *kb_serial);
void lcd_ui_show_switching(adapter_mode_t target_mode);

/**
 * Rotate the Host 240x240 LCD by +90 degrees (0 -> 90 -> 180 -> 270 -> 0)
 * and persist the orientation in NVS.
 */
void lcd_ui_rotate_next(void);

/**
 * Toggle Eco / Power-Save mode: powers off the ST7789 panel + backlight,
 * pauses GIF animation to save power, and persists the state in NVS.
 */
void lcd_ui_toggle_eco(void);
bool lcd_ui_is_eco(void);

#ifdef __cplusplus
}
#endif
