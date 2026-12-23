#pragma once

#include <stdbool.h>
#include <stdint.h>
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
void lcd_ui_set_rssi(int8_t rssi_dbm);
void lcd_ui_set_power(bool usb_powered, uint8_t bat_pct, int bat_mv);
void lcd_ui_set_usb_connected(bool connected, const char *kb_serial);
void lcd_ui_set_kb_version(const char *ver_str);
void lcd_ui_show_switching(adapter_mode_t target_mode);
void lcd_ui_show_banner(const char *line1, const char *line2, uint32_t hold_ms);

/**
 * Rotate the Host 240x240 LCD by +90 degrees (0 -> 90 -> 180 -> 270 -> 0)
 * and persist the orientation in NVS.
 */
void lcd_ui_rotate_next(void);

/**
 * Toggle manual Eco / Power-Save mode: powers off the ST7789 panel + backlight,
 * pauses GIF animation to save power, and persists the state in NVS.
 */
void lcd_ui_toggle_eco(void);

/**
 * Set transient idle Auto-Eco sleep state (does not overwrite manual NVS eco).
 */
void lcd_ui_set_idle_eco(bool idle_eco);
bool lcd_ui_is_eco(void);

/**
 * Dynamic GIF partition (`gif_data`) control. Always pause before flash writes.
 */
void lcd_ui_pause_gif(void);
void lcd_ui_reload_gif(void);
bool lcd_ui_has_custom_gif(void);

#ifdef __cplusplus
}
#endif
