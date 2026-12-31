#include "lcd_ui.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "asuka_host_anim.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mini_font5x7.h"
#include "nvs.h"
#include "sdkconfig.h"

static const char *TAG = "lcd_ui";

/* ESP32-S3-USB-OTG onboard 1.3" ST7789 240x240 pinout */
#define HOST_LCD_SPI_HOST   SPI2_HOST
#define HOST_LCD_PIN_SCLK   6
#define HOST_LCD_PIN_MOSI   7
#define HOST_LCD_PIN_CS     5
#define HOST_LCD_PIN_DC     4
#define HOST_LCD_PIN_RST    8
#define HOST_LCD_PIN_BL     9
#define HOST_LCD_H_RES      240
#define HOST_LCD_V_RES      240

/* Layout: 16px top NERV header + 204px animated Asuka (120x102 2x2) + 20px bottom NERV HUD */
#define TOP_BAR_H           16
#define ART_Y               16
#define BOT_BAR_Y           220
#define BOT_BAR_H           20

#if CONFIG_HOST_ENABLE_LCD

static esp_lcd_panel_handle_t s_panel = NULL;
static SemaphoreHandle_t s_mutex = NULL;
static SemaphoreHandle_t s_tx_done = NULL;
static adapter_mode_t s_mode = ADAPTER_MODE_ESPNOW;
static bool s_radio_conn = false;
static bool s_usb_conn = false;
static volatile bool s_anim_paused = false;
static volatile bool s_manual_eco = false;
static volatile bool s_idle_eco = false;
static bool s_rssi_valid = false;
static int8_t s_rssi_dbm = 0;
static bool s_pwr_valid = false;
static bool s_pwr_usb = true;
static uint8_t s_pwr_pct = 100;
static int s_pwr_mv = 0;
static uint8_t s_rotation = 0; /* 0=0, 1=90, 2=180, 3=270 */
static char s_mac_str[20] = "--:--:--:--:--:--";
static char s_kb_oryx[12] = "";
static char s_kb_qmk[12] = "";
static bool s_kb_from_probe = false;
static uint16_t *s_line_buf = NULL; /* 240 * 16 RGB565 pixels (7.6 KB) */

/* Memory-mapped custom GIF animation from `gif_data` partition */
static esp_partition_mmap_handle_t s_gif_mmap = 0;
static const void *s_gif_map_ptr = NULL;
static const wireless_gif_header_t *s_gif_hdr = NULL;
static const uint8_t *s_gif_pixels = NULL;
static bool s_gif_custom = false;

static inline bool lcd_effective_eco(void)
{
    return s_manual_eco || s_idle_eco;
}

static void lcd_unmap_custom_gif_locked(void)
{
    if (s_gif_map_ptr) {
        esp_partition_munmap(s_gif_mmap);
        s_gif_map_ptr = NULL;
        s_gif_mmap = 0;
    }
    s_gif_hdr = NULL;
    s_gif_pixels = NULL;
    s_gif_custom = false;
}

static void lcd_load_custom_gif_locked(void)
{
    lcd_unmap_custom_gif_locked();
    const esp_partition_t *part = esp_partition_find_first(
        ESP_PARTITION_TYPE_DATA, 0x40, "gif_data");
    if (!part || part->size <= sizeof(wireless_gif_header_t)) {
        return;
    }
    const void *ptr = NULL;
    esp_partition_mmap_handle_t handle = 0;
    if (esp_partition_mmap(part, 0, part->size, ESP_PARTITION_MMAP_DATA, &ptr, &handle) != ESP_OK || !ptr) {
        return;
    }
    const wireless_gif_header_t *hdr = (const wireless_gif_header_t *)ptr;
    size_t frame_bytes = (size_t)hdr->width * (size_t)hdr->height;
    size_t needed = sizeof(wireless_gif_header_t) + frame_bytes * (size_t)hdr->frames;
    if (hdr->magic == WIRELESS_GIF_MAGIC &&
        hdr->width > 0 && hdr->width <= HOST_LCD_H_RES &&
        hdr->height > 0 && hdr->height <= (BOT_BAR_Y - ART_Y) &&
        hdr->frames >= 1 && hdr->frames <= WIRELESS_GIF_MAX_FRAMES &&
        hdr->delay_ms >= 10 && hdr->delay_ms <= 5000 &&
        needed <= part->size) {
        s_gif_mmap = handle;
        s_gif_map_ptr = ptr;
        s_gif_hdr = hdr;
        s_gif_pixels = (const uint8_t *)ptr + sizeof(wireless_gif_header_t);
        s_gif_custom = true;
        ESP_LOGI(TAG, "Loaded custom ZGIF from flash: %ux%u %uF %ums",
                 hdr->width, hdr->height, hdr->frames, hdr->delay_ms);
    } else {
        esp_partition_munmap(handle);
    }
}

static bool IRAM_ATTR lcd_on_color_trans_done(esp_lcd_panel_io_handle_t panel_io,
                                              esp_lcd_panel_io_event_data_t *edata,
                                              void *user_ctx)
{
    (void)panel_io;
    (void)edata;
    (void)user_ctx;
    BaseType_t hp_woken = pdFALSE;
    if (s_tx_done) {
        xSemaphoreGiveFromISR(s_tx_done, &hp_woken);
    }
    return hp_woken == pdTRUE;
}

static esp_err_t lcd_draw_bitmap_sync(int x0, int y0, int x1, int y1, const void *color_data)
{
    if (!s_panel) {
        return ESP_ERR_INVALID_STATE;
    }
    if (s_tx_done) {
        xSemaphoreTake(s_tx_done, 0); /* Clear any stale token */
    }
    esp_err_t err = esp_lcd_panel_draw_bitmap(s_panel, x0, y0, x1, y1, color_data);
    if (err == ESP_OK && s_tx_done) {
        xSemaphoreTake(s_tx_done, pdMS_TO_TICKS(100));
    }
    return err;
}

static void lcd_fill_rect(int x, int y, int w, int h, uint16_t color_be)
{
    if (!s_panel || !s_line_buf || w <= 0 || h <= 0) {
        return;
    }
    if (w > HOST_LCD_H_RES) {
        w = HOST_LCD_H_RES;
    }
    const int chunk_rows = 16;
    int fill_rows = (h < chunk_rows) ? h : chunk_rows;
    int fill_px = w * fill_rows;
    for (int i = 0; i < fill_px; i++) {
        s_line_buf[i] = color_be;
    }
    for (int row = 0; row < h; row += chunk_rows) {
        int rows = (row + chunk_rows <= h) ? chunk_rows : (h - row);
        lcd_draw_bitmap_sync(x, y + row, x + w, y + row + rows, s_line_buf);
    }
}

static void lcd_draw_text(int x, int y, const char *text, int scale, uint16_t fg_be, uint16_t bg_be)
{
    if (!s_panel || !text || scale < 1) {
        return;
    }
    const int char_w = 6 * scale;
    const int char_h = 8 * scale;
    uint16_t *glyph_buf = heap_caps_malloc((size_t)char_w * char_h * sizeof(uint16_t), MALLOC_CAP_DMA);
    if (!glyph_buf) {
        return;
    }

    int cursor_x = x;
    while (*text && cursor_x + char_w <= HOST_LCD_H_RES) {
        const uint8_t *cols = mini_font_glyph(*text++);
        for (int py = 0; py < char_h; py++) {
            int row = py / scale;
            for (int px = 0; px < char_w; px++) {
                int col = px / scale;
                bool on = (col < 5 && row < 7) && ((cols[col] >> row) & 0x01);
                glyph_buf[py * char_w + px] = on ? fg_be : bg_be;
            }
        }
        lcd_draw_bitmap_sync(cursor_x, y, cursor_x + char_w, y + char_h, glyph_buf);
        cursor_x += char_w;
    }
    heap_caps_free(glyph_buf);
}

static void lcd_draw_anim_frame_locked(uint8_t frame_idx)
{
    if (!s_panel || !s_line_buf) {
        return;
    }

    const uint8_t *src = NULL;
    const uint16_t *pal = NULL;
    int src_w = ASUKA_HOST_W;
    int src_h = ASUKA_HOST_H;
    uint16_t total_frames = ASUKA_HOST_FRAMES;

    if (s_gif_custom && s_gif_hdr && s_gif_pixels) {
        src_w = s_gif_hdr->width;
        src_h = s_gif_hdr->height;
        total_frames = s_gif_hdr->frames;
        pal = s_gif_hdr->palette;
        uint16_t idx = frame_idx % total_frames;
        src = s_gif_pixels + (size_t)idx * (size_t)src_w * (size_t)src_h;
    } else {
        pal = asuka_host_palette;
        src = asuka_host_frames[frame_idx % total_frames];
    }

    if (src_w * 2 <= HOST_LCD_H_RES && src_h * 2 <= (BOT_BAR_Y - ART_Y)) {
        const int src_chunk = 8; /* 8 source rows -> 16 output rows */
        int x0 = (HOST_LCD_H_RES - src_w * 2) / 2;
        int y_base = ART_Y + ((BOT_BAR_Y - ART_Y) - src_h * 2) / 2;
        for (int sy = 0; sy < src_h; sy += src_chunk) {
            int rows = (sy + src_chunk <= src_h) ? src_chunk : (src_h - sy);
            for (int r = 0; r < rows; r++) {
                const uint8_t *srow = &src[(sy + r) * src_w];
                uint16_t *drow0 = &s_line_buf[(r * 2) * (src_w * 2)];
                uint16_t *drow1 = &s_line_buf[(r * 2 + 1) * (src_w * 2)];
                for (int sx = 0; sx < src_w; sx++) {
                    uint16_t c = pal[srow[sx]];
                    int dx = sx * 2;
                    drow0[dx]     = c;
                    drow0[dx + 1] = c;
                    drow1[dx]     = c;
                    drow1[dx + 1] = c;
                }
            }
            int y0 = y_base + sy * 2;
            lcd_draw_bitmap_sync(x0, y0, x0 + src_w * 2, y0 + rows * 2, s_line_buf);
        }
    } else {
        const int chunk_rows = 16;
        int x0 = (HOST_LCD_H_RES - src_w) / 2;
        int y_base = ART_Y + ((BOT_BAR_Y - ART_Y) - src_h) / 2;
        for (int sy = 0; sy < src_h; sy += chunk_rows) {
            int rows = (sy + chunk_rows <= src_h) ? chunk_rows : (src_h - sy);
            for (int r = 0; r < rows; r++) {
                const uint8_t *srow = &src[(sy + r) * src_w];
                uint16_t *drow = &s_line_buf[r * src_w];
                for (int sx = 0; sx < src_w; sx++) {
                    drow[sx] = pal[srow[sx]];
                }
            }
            int y0 = y_base + sy;
            lcd_draw_bitmap_sync(x0, y0, x0 + src_w, y0 + rows, s_line_buf);
        }
    }
}

static void lcd_anim_task(void *arg)
{
    (void)arg;
    uint8_t frame = 0;
    while (1) {
        uint32_t delay_ms = ASUKA_HOST_DELAY_MS;
        bool eco = lcd_effective_eco();
        if (!s_anim_paused && !eco && s_mutex) {
            if (xSemaphoreTake(s_mutex, pdMS_TO_TICKS(50)) == pdTRUE) {
                if (!s_anim_paused && !lcd_effective_eco()) {
                    uint16_t total = (s_gif_custom && s_gif_hdr) ? s_gif_hdr->frames : ASUKA_HOST_FRAMES;
                    delay_ms = (s_gif_custom && s_gif_hdr) ? s_gif_hdr->delay_ms : ASUKA_HOST_DELAY_MS;
                    lcd_draw_anim_frame_locked(frame);
                    frame = (uint8_t)((frame + 1) % total);
                }
                xSemaphoreGive(s_mutex);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(eco ? 250 : delay_ms));
    }
}

static int lcd_rssi_to_bars(int8_t rssi_dbm)
{
    if (rssi_dbm >= -55) return 5;
    if (rssi_dbm >= -65) return 4;
    if (rssi_dbm >= -74) return 3;
    if (rssi_dbm >= -82) return 2;
    return 1;
}

static void lcd_draw_evangelion_rf_bars_locked(int x, int y, int bars, bool connected, bool is_ble)
{
    if (!s_panel || !s_line_buf) return;
    const int w = 32;
    const int h = 16;
    const uint16_t c_bg      = rgb565_be(10, 8, 12);
    const uint16_t c_bracket = (!connected || bars <= 2)
                                   ? rgb565_be(220, 24, 38)
                                   : rgb565_be(185, 55, 22);
    const uint16_t c_dim     = rgb565_be(48, 18, 22);

    for (int i = 0; i < w * h; i++) {
        s_line_buf[i] = c_bg;
    }

    /* Evangelion [ ] telemetry corner brackets with 4px serifs */
    for (int py = 0; py < h; py++) {
        s_line_buf[py * w + 0]     = c_bracket;
        s_line_buf[py * w + (w - 1)] = c_bracket;
    }
    for (int px = 0; px < 4; px++) {
        s_line_buf[0 * w + px]               = c_bracket;
        s_line_buf[(h - 1) * w + px]         = c_bracket;
        s_line_buf[0 * w + (w - 1 - px)]     = c_bracket;
        s_line_buf[(h - 1) * w + (w - 1 - px)] = c_bracket;
    }

    /* 5 rising stepped columns, each 4px wide with 2px gap and 2px LED cells + 1px scanline */
    for (int col = 0; col < 5; col++) {
        bool lit = connected && (col < bars);
        uint16_t c_cell = c_dim;
        if (lit) {
            if (bars <= 2) {
                c_cell = rgb565_be(235, 35, 45);   /* NERV Crimson alert */
            } else if (is_ble) {
                c_cell = (col <= 1) ? rgb565_be(40, 145, 215) : rgb565_be(80, 210, 255); /* MAGI Cyan */
            } else if (col <= 1) {
                c_cell = rgb565_be(255, 130, 0);   /* NERV Orange */
            } else if (col <= 3) {
                c_cell = rgb565_be(255, 195, 30);  /* NERV Amber */
            } else {
                c_cell = rgb565_be(64, 245, 120);  /* EVA-01 Green */
            }
        }
        int x0 = 2 + col * 6;
        for (int cell = 0; cell <= col; cell++) {
            int cy = 13 - cell * 3;
            for (int r = 0; r < 2; r++) {
                int py = cy + r;
                if (py >= 0 && py < h) {
                    for (int dx = 0; dx < 4; dx++) {
                        s_line_buf[py * w + x0 + dx] = c_cell;
                    }
                }
            }
        }
    }

    lcd_draw_bitmap_sync(x, y, x + w, y + h, s_line_buf);
}

static int lcd_bat_to_bars(uint8_t bat_pct)
{
    if (bat_pct >= 80) return 5;
    if (bat_pct >= 60) return 4;
    if (bat_pct >= 40) return 3;
    if (bat_pct >= 20) return 2;
    return 1;
}

static void lcd_draw_evangelion_pwr_bars_locked(int x, int y, int bars, bool usb_only, bool charging, bool critical)
{
    if (!s_panel || !s_line_buf) return;
    const int w = 32;
    const int h = 16;
    const uint16_t c_bg      = rgb565_be(10, 8, 12);
    const uint16_t c_bracket = critical
                                   ? rgb565_be(220, 24, 38)
                                   : ((usb_only || charging) ? rgb565_be(45, 130, 180)
                                                             : rgb565_be(185, 55, 22));
    const uint16_t c_dim     = charging ? rgb565_be(22, 36, 48) : rgb565_be(48, 18, 22);

    for (int i = 0; i < w * h; i++) {
        s_line_buf[i] = c_bg;
    }

    /* Evangelion [ ] telemetry corner brackets with 4px serifs */
    for (int py = 0; py < h; py++) {
        s_line_buf[py * w + 0]       = c_bracket;
        s_line_buf[py * w + (w - 1)] = c_bracket;
    }
    for (int px = 0; px < 4; px++) {
        s_line_buf[0 * w + px]                 = c_bracket;
        s_line_buf[(h - 1) * w + px]           = c_bracket;
        s_line_buf[0 * w + (w - 1 - px)]       = c_bracket;
        s_line_buf[(h - 1) * w + (w - 1 - px)] = c_bracket;
    }

    /* 5 uniform full-height segmented columns matching the RF scanline grid */
    for (int col = 0; col < 5; col++) {
        bool lit = (col < bars);
        uint16_t c_cell = c_dim;
        if (lit) {
            if (usb_only || charging) {
                c_cell = (col <= 2) ? rgb565_be(40, 155, 225) : rgb565_be(90, 220, 255); /* MAGI Cyan */
            } else if (critical) {
                c_cell = rgb565_be(235, 35, 45);   /* NERV Crimson */
            } else if (bars == 2) {
                c_cell = rgb565_be(255, 145, 15);  /* NERV Amber-Orange */
            } else if (col <= 1) {
                c_cell = rgb565_be(255, 130, 0);   /* NERV Orange */
            } else if (col <= 3) {
                c_cell = rgb565_be(255, 195, 30);  /* NERV Amber */
            } else {
                c_cell = rgb565_be(64, 245, 120);  /* EVA-01 Green */
            }
        }
        int x0 = 2 + col * 6;
        for (int cell = 0; cell < 5; cell++) {
            int cy = 13 - cell * 3;
            for (int r = 0; r < 2; r++) {
                int py = cy + r;
                if (py >= 0 && py < h) {
                    for (int dx = 0; dx < 4; dx++) {
                        s_line_buf[py * w + x0 + dx] = c_cell;
                    }
                }
            }
        }
    }

    lcd_draw_bitmap_sync(x, y, x + w, y + h, s_line_buf);
}

static void lcd_draw_evangelion_ext_badge_locked(int x, int y)
{
    if (!s_panel || !s_line_buf) return;
    const int w = 52;
    const int h = 16;
    const uint16_t c_bg      = rgb565_be(10, 8, 12);
    const uint16_t c_plate   = rgb565_be(12, 22, 32);
    const uint16_t c_bracket = rgb565_be(45, 130, 180);
    const uint16_t c_text    = rgb565_be(80, 210, 255);

    for (int i = 0; i < w * h; i++) {
        s_line_buf[i] = c_bg;
    }

    /* Recessed MAGI slate inner plate */
    for (int py = 2; py <= 13; py++) {
        for (int px = 2; px <= 49; px++) {
            s_line_buf[py * w + px] = c_plate;
        }
    }

    /* Evangelion [ ] telemetry corner brackets with 5px serifs */
    for (int py = 0; py < h; py++) {
        s_line_buf[py * w + 0]       = c_bracket;
        s_line_buf[py * w + (w - 1)] = c_bracket;
    }
    for (int px = 0; px < 5; px++) {
        s_line_buf[0 * w + px]                 = c_bracket;
        s_line_buf[(h - 1) * w + px]           = c_bracket;
        s_line_buf[0 * w + (w - 1 - px)]       = c_bracket;
        s_line_buf[(h - 1) * w + (w - 1 - px)] = c_bracket;
    }

    lcd_draw_bitmap_sync(x, y, x + w, y + h, s_line_buf);
    lcd_draw_text(x + 5, y + 4, "EXT:USB", 1, c_text, c_plate);
}

static void lcd_redraw_hud_locked(void)
{
    if (!s_panel || lcd_effective_eco()) return;

    /* Evangelion Unit-02 / NERV MAGI palette */
    const uint16_t c_bg      = rgb565_be(10, 8, 12);
    const uint16_t c_crimson = rgb565_be(220, 24, 38);
    const uint16_t c_orange  = rgb565_be(255, 130, 0);
    const uint16_t c_green   = rgb565_be(64, 240, 120);
    const uint16_t c_amber   = rgb565_be(255, 200, 40);
    const uint16_t c_mode    = (s_mode == ADAPTER_MODE_ESPNOW)
                                   ? rgb565_be(255, 145, 20)   /* NERV Orange for 2.4GHz */
                                   : rgb565_be(80, 195, 255);  /* MAGI Cyan for BLE */

    /* --- Top compact NERV header (16px) --- */
    lcd_fill_rect(0, 0, HOST_LCD_H_RES, TOP_BAR_H - 1, c_bg);
    lcd_fill_rect(0, TOP_BAR_H - 1, HOST_LCD_H_RES, 1, c_crimson);
    lcd_draw_text(6, 4, "EVA-02 // MAGI", 1, c_orange, c_bg);

    char mode_tag[16];
    snprintf(mode_tag, sizeof(mode_tag), "[%s]", adapter_mode_name(s_mode));
    int tag_x = HOST_LCD_H_RES - (int)strlen(mode_tag) * 6 - 6;
    lcd_draw_text(tag_x, 4, mode_tag, 1, c_mode, c_bg);

    /* --- Bottom compact NERV telemetry footer (20px) --- */
    lcd_fill_rect(0, BOT_BAR_Y, HOST_LCD_H_RES, 1, c_crimson);
    lcd_fill_rect(0, BOT_BAR_Y + 1, HOST_LCD_H_RES, BOT_BAR_H - 1, c_bg);

    bool is_ble = (s_mode != ADAPTER_MODE_ESPNOW);
    int bars = 0;
    if (s_radio_conn) {
        if (!is_ble && s_rssi_valid) {
            bars = lcd_rssi_to_bars(s_rssi_dbm);
        } else {
            bars = 4;
        }
    }
    uint16_t rf_lbl_color = !s_radio_conn ? c_amber : (is_ble ? rgb565_be(80, 195, 255) : c_orange);
    lcd_draw_text(3, BOT_BAR_Y + 6, "RF", 1, rf_lbl_color, c_bg);
    lcd_draw_evangelion_rf_bars_locked(17, BOT_BAR_Y + 2, bars, s_radio_conn, is_ble);
    lcd_fill_rect(51, BOT_BAR_Y + 3, 1, 14, c_crimson);

    if (!s_usb_conn) {
        lcd_draw_text(55, BOT_BAR_Y + 6, "KB:WAIT", 1, c_amber, c_bg);
    } else if (s_kb_oryx[0] && s_kb_qmk[0]) {
        char ver_buf[36];
        snprintf(ver_buf, sizeof(ver_buf), "ORX:%s QMK:%s", s_kb_oryx, s_kb_qmk);
        lcd_draw_text(55, BOT_BAR_Y + 6, ver_buf, 1, c_green, c_bg);
    } else if (s_kb_qmk[0]) {
        char ver_buf[28];
        snprintf(ver_buf, sizeof(ver_buf), "QMK:%s", s_kb_qmk);
        lcd_draw_text(55, BOT_BAR_Y + 6, ver_buf, 1, c_green, c_bg);
    } else if (s_kb_oryx[0]) {
        char ver_buf[28];
        snprintf(ver_buf, sizeof(ver_buf), "ORX:%s", s_kb_oryx);
        lcd_draw_text(55, BOT_BAR_Y + 6, ver_buf, 1, c_green, c_bg);
    } else {
        lcd_draw_text(55, BOT_BAR_Y + 6, "KB:OK", 1, c_green, c_bg);
    }

    if (s_pwr_valid) {
        bool has_bat = (s_pwr_mv >= 2500);
        lcd_fill_rect(181, BOT_BAR_Y + 3, 1, 14, c_crimson);
        if (!has_bat) {
            lcd_draw_evangelion_ext_badge_locked(185, BOT_BAR_Y + 2);
        } else {
            bool charging = s_pwr_usb;
            int pwr_bars = lcd_bat_to_bars(s_pwr_pct);
            bool critical = (!charging && s_pwr_pct <= 15);
            const char *pwr_lbl = charging ? "CHG" : "BAT";
            uint16_t pwr_color = charging
                                     ? rgb565_be(80, 195, 255)
                                     : (critical ? c_crimson : ((s_pwr_pct < 35) ? c_amber : c_green));
            lcd_draw_text(185, BOT_BAR_Y + 6, pwr_lbl, 1, pwr_color, c_bg);
            lcd_draw_evangelion_pwr_bars_locked(205, BOT_BAR_Y + 2, pwr_bars, false, charging, critical);
        }
    }
}

static void lcd_apply_rotation_locked(uint8_t rot)
{
    if (!s_panel) return;
    rot &= 0x03;
    s_rotation = rot;
    switch (rot) {
        case 0:
            esp_lcd_panel_swap_xy(s_panel, false);
            esp_lcd_panel_mirror(s_panel, false, false);
            esp_lcd_panel_set_gap(s_panel, 0, 0);
            break;
        case 1:
            esp_lcd_panel_swap_xy(s_panel, true);
            esp_lcd_panel_mirror(s_panel, true, false);
            esp_lcd_panel_set_gap(s_panel, 0, 0);
            break;
        case 2:
            esp_lcd_panel_swap_xy(s_panel, false);
            esp_lcd_panel_mirror(s_panel, true, true);
            esp_lcd_panel_set_gap(s_panel, 0, 80);
            break;
        case 3:
            esp_lcd_panel_swap_xy(s_panel, true);
            esp_lcd_panel_mirror(s_panel, false, true);
            esp_lcd_panel_set_gap(s_panel, 80, 0);
            break;
    }
}

static uint8_t lcd_load_rotation_nvs(void)
{
    nvs_handle_t h;
    uint8_t val = 0;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_u8(h, "host_rot", &val);
        nvs_close(h);
    }
    return (uint8_t)(val & 0x03);
}

static void lcd_save_rotation_nvs(uint8_t rot)
{
    nvs_handle_t h;
    if (nvs_open("adapter", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_u8(h, "host_rot", rot & 0x03);
        nvs_commit(h);
        nvs_close(h);
    }
}

static bool lcd_load_eco_nvs(void)
{
    nvs_handle_t h;
    uint8_t val = 0;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_u8(h, "host_eco", &val);
        nvs_close(h);
    }
    return val != 0;
}

static void lcd_save_eco_nvs(bool eco)
{
    nvs_handle_t h;
    if (nvs_open("adapter", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_u8(h, "host_eco", eco ? 1 : 0);
        nvs_commit(h);
        nvs_close(h);
    }
}

esp_err_t lcd_ui_init(void)
{
    s_mutex = xSemaphoreCreateMutex();
    s_tx_done = xSemaphoreCreateBinary();
    if (!s_mutex || !s_tx_done) {
        return ESP_ERR_NO_MEM;
    }

    s_line_buf = heap_caps_malloc(HOST_LCD_H_RES * 16 * sizeof(uint16_t), MALLOC_CAP_DMA);
    if (!s_line_buf) {
        return ESP_ERR_NO_MEM;
    }

    gpio_config_t bl_conf = {
        .pin_bit_mask = (1ULL << HOST_LCD_PIN_BL),
        .mode = GPIO_MODE_OUTPUT,
    };
    gpio_config(&bl_conf);
    gpio_set_level(HOST_LCD_PIN_BL, 0);

    spi_bus_config_t buscfg = {
        .sclk_io_num = HOST_LCD_PIN_SCLK,
        .mosi_io_num = HOST_LCD_PIN_MOSI,
        .miso_io_num = -1,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = HOST_LCD_H_RES * 32 * sizeof(uint16_t),
    };
    ESP_ERROR_CHECK(spi_bus_initialize(HOST_LCD_SPI_HOST, &buscfg, SPI_DMA_CH_AUTO));

    esp_lcd_panel_io_handle_t io_handle = NULL;
    esp_lcd_panel_io_spi_config_t io_config = {
        .dc_gpio_num = HOST_LCD_PIN_DC,
        .cs_gpio_num = HOST_LCD_PIN_CS,
        .pclk_hz = 40 * 1000 * 1000,
        .lcd_cmd_bits = 8,
        .lcd_param_bits = 8,
        .spi_mode = 0,
        .trans_queue_depth = 10,
        .on_color_trans_done = lcd_on_color_trans_done,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)HOST_LCD_SPI_HOST, &io_config, &io_handle));

    esp_lcd_panel_dev_config_t panel_config = {
        .reset_gpio_num = HOST_LCD_PIN_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .bits_per_pixel = 16,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_st7789(io_handle, &panel_config, &s_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_reset(s_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_init(s_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_invert_color(s_panel, true));
    lcd_apply_rotation_locked(lcd_load_rotation_nvs());
    lcd_load_custom_gif_locked();
    s_manual_eco = lcd_load_eco_nvs();
    s_idle_eco = false;
    bool eco = lcd_effective_eco();
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(s_panel, !eco));

    gpio_set_level(HOST_LCD_PIN_BL, eco ? 0 : 1);

    /* Low-priority animation task so HID/radio latency is unaffected */
    xTaskCreatePinnedToCore(lcd_anim_task, "lcd_anim", 3072, NULL, 1, NULL, 1);
    ESP_LOGI(TAG, "ST7789 240x240 EVA-02 Animated HUD initialized (%s, %u frames)",
             s_gif_custom ? "custom ZGIF" : "built-in",
             s_gif_custom && s_gif_hdr ? s_gif_hdr->frames : ASUKA_HOST_FRAMES);
    return ESP_OK;
}

void lcd_ui_set_mode(adapter_mode_t mode, const char *mac_str)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    s_mode = mode;
    if (mac_str) {
        snprintf(s_mac_str, sizeof(s_mac_str), "%s", mac_str);
    }
    lcd_redraw_hud_locked();
    xSemaphoreGive(s_mutex);
}

void lcd_ui_set_radio_connected(bool connected)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    if (s_radio_conn != connected) {
        s_radio_conn = connected;
        if (!connected) {
            s_rssi_valid = false;
        }
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
}

void lcd_ui_set_rssi(int8_t rssi_dbm)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    bool was_valid = s_rssi_valid;
    int prev_bars = was_valid ? lcd_rssi_to_bars(s_rssi_dbm) : -1;
    int next_bars = lcd_rssi_to_bars(rssi_dbm);
    s_rssi_dbm = rssi_dbm;
    s_rssi_valid = true;
    if (!was_valid || prev_bars != next_bars) {
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
}

void lcd_ui_set_power(bool usb_powered, uint8_t bat_pct, int bat_mv)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    bool prev_has_bat = s_pwr_valid && (s_pwr_mv >= 2500);
    bool next_has_bat = (bat_mv >= 2500);
    bool changed = (!s_pwr_valid || s_pwr_usb != usb_powered || prev_has_bat != next_has_bat ||
                    (next_has_bat && (lcd_bat_to_bars(s_pwr_pct) != lcd_bat_to_bars(bat_pct) ||
                                      (s_pwr_pct <= 15) != (bat_pct <= 15))));
    s_pwr_valid = true;
    s_pwr_usb = usb_powered;
    s_pwr_pct = bat_pct;
    s_pwr_mv = bat_mv;
    if (changed) {
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
}

static void lcd_parse_kb_version_locked(const char *ver_str)
{
    s_kb_oryx[0] = '\0';
    s_kb_qmk[0] = '\0';
    if (!ver_str || !ver_str[0]) {
        return;
    }
    /* Expected format: "#42", "WAZaM/wOW653", "WAZaM/wOW653+444605", or "v42+#27" */
    const char *slash = strchr(ver_str, '/');
    const char *rev = slash ? (slash + 1) : ver_str;
    const char *plus = strchr(rev, '+');
    if (plus) {
        size_t olen = (size_t)(plus - rev);
        if (olen >= sizeof(s_kb_oryx)) olen = sizeof(s_kb_oryx) - 1;
        memcpy(s_kb_oryx, rev, olen);
        s_kb_oryx[olen] = '\0';
        snprintf(s_kb_qmk, sizeof(s_kb_qmk), "%.6s", plus + 1);
    } else if (rev[0] == '#') {
        snprintf(s_kb_qmk, sizeof(s_kb_qmk), "%.8s", rev);
    } else {
        snprintf(s_kb_oryx, sizeof(s_kb_oryx), "%.8s", rev);
    }
}

void lcd_ui_set_usb_connected(bool connected, const char *kb_serial)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    s_usb_conn = connected;
    if (!connected) {
        s_kb_from_probe = false;
        s_kb_oryx[0] = '\0';
        s_kb_qmk[0] = '\0';
    } else if (!s_kb_from_probe && kb_serial && kb_serial[0]) {
        lcd_parse_kb_version_locked(kb_serial);
    }
    lcd_redraw_hud_locked();
    xSemaphoreGive(s_mutex);
}

void lcd_ui_set_kb_version(const char *ver_str)
{
    if (!s_mutex || !ver_str || !ver_str[0]) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    char prev_oryx[sizeof(s_kb_oryx)];
    char prev_qmk[sizeof(s_kb_qmk)];
    memcpy(prev_oryx, s_kb_oryx, sizeof(prev_oryx));
    memcpy(prev_qmk, s_kb_qmk, sizeof(prev_qmk));
    lcd_parse_kb_version_locked(ver_str);
    s_kb_from_probe = true;
    bool changed = (strcmp(prev_oryx, s_kb_oryx) != 0 || strcmp(prev_qmk, s_kb_qmk) != 0);
    if (s_usb_conn && changed) {
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
}

void lcd_ui_show_switching(adapter_mode_t target_mode)
{
    if (!s_mutex || !s_panel) return;
    s_anim_paused = true;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    const uint16_t c_bg      = rgb565_be(12, 6, 8);
    const uint16_t c_crimson = rgb565_be(220, 24, 38);
    const uint16_t c_orange  = rgb565_be(255, 130, 0);
    const uint16_t c_white   = rgb565_be(255, 245, 235);

    lcd_fill_rect(0, 0, HOST_LCD_H_RES, HOST_LCD_V_RES, c_bg);
    lcd_fill_rect(0, 56, HOST_LCD_H_RES, 4, c_crimson);
    lcd_fill_rect(0, 176, HOST_LCD_H_RES, 4, c_crimson);
    lcd_draw_text(22, 76, "NERV // MODE SHIFT", 2, c_orange, c_bg);
    lcd_draw_text(36, 120, adapter_mode_name(target_mode), 3, c_white, c_bg);
    xSemaphoreGive(s_mutex);
}

void lcd_ui_show_banner(const char *line1, const char *line2, uint32_t hold_ms)
{
    if (!s_mutex || !s_panel || lcd_effective_eco()) return;
    bool prev_paused = s_anim_paused;
    s_anim_paused = true;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    const uint16_t c_bg      = rgb565_be(12, 6, 8);
    const uint16_t c_crimson = rgb565_be(220, 24, 38);
    const uint16_t c_orange  = rgb565_be(255, 130, 0);
    const uint16_t c_white   = rgb565_be(255, 245, 235);

    lcd_fill_rect(0, 0, HOST_LCD_H_RES, HOST_LCD_V_RES, c_bg);
    lcd_fill_rect(0, 56, HOST_LCD_H_RES, 4, c_crimson);
    lcd_fill_rect(0, 176, HOST_LCD_H_RES, 4, c_crimson);
    if (line1) lcd_draw_text(16, 84, line1, 2, c_orange, c_bg);
    if (line2) lcd_draw_text(16, 124, line2, 2, c_white, c_bg);
    xSemaphoreGive(s_mutex);
    if (hold_ms > 0) {
        vTaskDelay(pdMS_TO_TICKS(hold_ms));
    }
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    s_anim_paused = prev_paused;
    if (!lcd_effective_eco()) {
        lcd_fill_rect(0, ART_Y, HOST_LCD_H_RES, BOT_BAR_Y - ART_Y, c_bg);
        lcd_redraw_hud_locked();
        lcd_draw_anim_frame_locked(0);
    }
    xSemaphoreGive(s_mutex);
}

void lcd_ui_rotate_next(void)
{
    if (!s_mutex || !s_panel) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    uint8_t next = (uint8_t)((s_rotation + 1) & 0x03);
    lcd_apply_rotation_locked(next);
    lcd_save_rotation_nvs(next);
    if (!lcd_effective_eco()) {
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
    ESP_LOGI(TAG, "Host LCD rotated to %d deg", next * 90);
}

static void lcd_apply_panel_eco_locked(bool eco)
{
    if (eco) {
        gpio_set_level(HOST_LCD_PIN_BL, 0);
        esp_lcd_panel_disp_on_off(s_panel, false);
    } else {
        esp_lcd_panel_disp_on_off(s_panel, true);
        lcd_fill_rect(0, ART_Y, HOST_LCD_H_RES, BOT_BAR_Y - ART_Y, rgb565_be(10, 8, 12));
        lcd_redraw_hud_locked();
        lcd_draw_anim_frame_locked(0);
        gpio_set_level(HOST_LCD_PIN_BL, 1);
    }
}

void lcd_ui_toggle_eco(void)
{
    if (!s_mutex || !s_panel) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    bool was_eff = lcd_effective_eco();
    bool next_manual = was_eff ? false : true;
    s_idle_eco = false;
    if (next_manual) {
        /* Brief confirmation banner before sleeping LCD & backlight */
        const uint16_t c_bg = rgb565_be(10, 8, 12);
        const uint16_t c_gr = rgb565_be(64, 240, 120);
        lcd_fill_rect(0, 0, HOST_LCD_H_RES, HOST_LCD_V_RES, c_bg);
        lcd_draw_text(34, 108, "ECO MODE: ON", 2, c_gr, c_bg);
        xSemaphoreGive(s_mutex);
        vTaskDelay(pdMS_TO_TICKS(450));
        xSemaphoreTake(s_mutex, portMAX_DELAY);
        s_manual_eco = true;
        lcd_apply_panel_eco_locked(true);
    } else {
        s_manual_eco = false;
        lcd_apply_panel_eco_locked(false);
    }
    lcd_save_eco_nvs(s_manual_eco);
    xSemaphoreGive(s_mutex);
    ESP_LOGI(TAG, "Host Manual Eco Mode -> %s", s_manual_eco ? "ON (LCD off)" : "OFF (LCD on)");
}

void lcd_ui_set_idle_eco(bool idle_eco)
{
    if (!s_mutex || !s_panel) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    bool prev_eff = lcd_effective_eco();
    s_idle_eco = idle_eco;
    bool next_eff = lcd_effective_eco();
    if (prev_eff != next_eff) {
        lcd_apply_panel_eco_locked(next_eff);
        ESP_LOGI(TAG, "Host Idle Eco -> %s", next_eff ? "SLEEP" : "WAKE");
    }
    xSemaphoreGive(s_mutex);
}

bool lcd_ui_is_eco(void)
{
    return lcd_effective_eco();
}

void lcd_ui_pause_gif(void)
{
    s_anim_paused = true;
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    lcd_unmap_custom_gif_locked();
    xSemaphoreGive(s_mutex);
}

void lcd_ui_reload_gif(void)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    lcd_load_custom_gif_locked();
    s_anim_paused = false;
    if (!lcd_effective_eco() && s_panel) {
        lcd_fill_rect(0, ART_Y, HOST_LCD_H_RES, BOT_BAR_Y - ART_Y, rgb565_be(10, 8, 12));
        lcd_redraw_hud_locked();
        lcd_draw_anim_frame_locked(0);
    }
    xSemaphoreGive(s_mutex);
}

bool lcd_ui_has_custom_gif(void)
{
    return s_gif_custom;
}

#else

esp_err_t lcd_ui_init(void) { return ESP_OK; }
void lcd_ui_set_mode(adapter_mode_t mode, const char *mac_str) { (void)mode; (void)mac_str; }
void lcd_ui_set_radio_connected(bool connected) { (void)connected; }
void lcd_ui_set_rssi(int8_t rssi_dbm) { (void)rssi_dbm; }
void lcd_ui_set_power(bool usb_powered, uint8_t bat_pct, int bat_mv) { (void)usb_powered; (void)bat_pct; (void)bat_mv; }
void lcd_ui_set_usb_connected(bool connected, const char *kb_serial) { (void)connected; (void)kb_serial; }
void lcd_ui_set_kb_version(const char *ver_str) { (void)ver_str; }
void lcd_ui_show_switching(adapter_mode_t target_mode) { (void)target_mode; }
void lcd_ui_show_banner(const char *line1, const char *line2, uint32_t hold_ms) { (void)line1; (void)line2; (void)hold_ms; }
void lcd_ui_rotate_next(void) {}
void lcd_ui_toggle_eco(void) {}
void lcd_ui_set_idle_eco(bool idle_eco) { (void)idle_eco; }
bool lcd_ui_is_eco(void) { return false; }
void lcd_ui_pause_gif(void) {}
void lcd_ui_reload_gif(void) {}
bool lcd_ui_has_custom_gif(void) { return false; }

#endif /* CONFIG_HOST_ENABLE_LCD */
