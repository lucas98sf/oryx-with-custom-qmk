#include "lcd_ui.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "asuka_host_anim.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_log.h"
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
static adapter_mode_t s_mode = ADAPTER_MODE_ESPNOW;
static bool s_radio_conn = false;
static bool s_usb_conn = false;
static volatile bool s_anim_paused = false;
static volatile bool s_eco_mode = false;
static uint8_t s_rotation = 0; /* 0=0, 1=90, 2=180, 3=270 */
static char s_mac_str[20] = "--:--:--:--:--:--";
static char s_kb_oryx[12] = "";
static char s_kb_qmk[12] = "";
static uint16_t *s_line_buf = NULL; /* 240 * 16 RGB565 pixels (7.6 KB) */

static void lcd_fill_rect(int x, int y, int w, int h, uint16_t color_be)
{
    if (!s_panel || w <= 0 || h <= 0) {
        return;
    }
    const int chunk_rows = 16;
    uint16_t *buf = malloc((size_t)w * chunk_rows * sizeof(uint16_t));
    if (!buf) {
        return;
    }
    for (int i = 0; i < w * chunk_rows; i++) {
        buf[i] = color_be;
    }
    for (int row = 0; row < h; row += chunk_rows) {
        int rows = (row + chunk_rows <= h) ? chunk_rows : (h - row);
        esp_lcd_panel_draw_bitmap(s_panel, x, y + row, x + w, y + row + rows, buf);
    }
    free(buf);
}

static void lcd_draw_text(int x, int y, const char *text, int scale, uint16_t fg_be, uint16_t bg_be)
{
    if (!s_panel || !text || scale < 1) {
        return;
    }
    const int char_w = 6 * scale;
    const int char_h = 8 * scale;
    uint16_t *glyph_buf = malloc((size_t)char_w * char_h * sizeof(uint16_t));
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
        esp_lcd_panel_draw_bitmap(s_panel, cursor_x, y, cursor_x + char_w, y + char_h, glyph_buf);
        cursor_x += char_w;
    }
    free(glyph_buf);
}

static void lcd_draw_anim_frame_locked(uint8_t frame_idx)
{
    if (!s_panel || !s_line_buf || frame_idx >= ASUKA_HOST_FRAMES) {
        return;
    }

    const uint8_t *src = asuka_host_frames[frame_idx];
    const int src_chunk = 8; /* 8 source rows -> 16 output rows (240x16) */

    for (int sy = 0; sy < ASUKA_HOST_H; sy += src_chunk) {
        int rows = (sy + src_chunk <= ASUKA_HOST_H) ? src_chunk : (ASUKA_HOST_H - sy);
        for (int r = 0; r < rows; r++) {
            const uint8_t *srow = &src[(sy + r) * ASUKA_HOST_W];
            uint16_t *drow0 = &s_line_buf[(r * 2) * HOST_LCD_H_RES];
            uint16_t *drow1 = &s_line_buf[(r * 2 + 1) * HOST_LCD_H_RES];
            for (int sx = 0; sx < ASUKA_HOST_W; sx++) {
                uint16_t c = asuka_host_palette[srow[sx]];
                int dx = sx * 2;
                drow0[dx]     = c;
                drow0[dx + 1] = c;
                drow1[dx]     = c;
                drow1[dx + 1] = c;
            }
        }
        int y0 = ART_Y + sy * 2;
        esp_lcd_panel_draw_bitmap(s_panel, 0, y0, HOST_LCD_H_RES, y0 + rows * 2, s_line_buf);
    }
}

static void lcd_anim_task(void *arg)
{
    (void)arg;
    uint8_t frame = 0;
    while (1) {
        if (!s_anim_paused && !s_eco_mode && s_mutex) {
            if (xSemaphoreTake(s_mutex, pdMS_TO_TICKS(50)) == pdTRUE) {
                if (!s_anim_paused && !s_eco_mode) {
                    lcd_draw_anim_frame_locked(frame);
                    frame = (uint8_t)((frame + 1) % ASUKA_HOST_FRAMES);
                }
                xSemaphoreGive(s_mutex);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(s_eco_mode ? 250 : ASUKA_HOST_DELAY_MS));
    }
}

static void lcd_redraw_hud_locked(void)
{
    if (!s_panel || s_eco_mode) return;

    /* Evangelion Unit-02 / NERV MAGI palette */
    const uint16_t c_bg      = rgb565_be(10, 8, 12);
    const uint16_t c_crimson = rgb565_be(220, 24, 38);
    const uint16_t c_orange  = rgb565_be(255, 130, 0);
    const uint16_t c_green   = rgb565_be(64, 240, 120);
    const uint16_t c_amber   = rgb565_be(255, 200, 40);
    const uint16_t c_muted   = rgb565_be(140, 115, 110);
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

    const char *rf_txt = s_radio_conn
                             ? "RF:OK"
                             : ((s_mode == ADAPTER_MODE_ESPNOW) ? "RF:RDY" : "RF:BLE");
    lcd_draw_text(4, BOT_BAR_Y + 6, rf_txt, 1, s_radio_conn ? c_green : c_amber, c_bg);
    lcd_draw_text(42, BOT_BAR_Y + 6, "|", 1, c_crimson, c_bg);

    if (!s_usb_conn) {
        lcd_draw_text(50, BOT_BAR_Y + 6, "KB:WAIT USB...", 1, c_amber, c_bg);
    } else if (s_kb_oryx[0] && s_kb_qmk[0]) {
        char ver_buf[36];
        snprintf(ver_buf, sizeof(ver_buf), "ORX:%s QMK:%s", s_kb_oryx, s_kb_qmk);
        lcd_draw_text(50, BOT_BAR_Y + 6, ver_buf, 1, c_green, c_bg);
    } else if (s_kb_oryx[0]) {
        char ver_buf[28];
        snprintf(ver_buf, sizeof(ver_buf), "ORX:%s", s_kb_oryx);
        lcd_draw_text(50, BOT_BAR_Y + 6, ver_buf, 1, c_green, c_bg);
    } else {
        lcd_draw_text(50, BOT_BAR_Y + 6, "KB:OK", 1, c_green, c_bg);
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
    if (!s_mutex) {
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
    s_eco_mode = lcd_load_eco_nvs();
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(s_panel, !s_eco_mode));

    gpio_set_level(HOST_LCD_PIN_BL, s_eco_mode ? 0 : 1);

    /* Low-priority animation task so HID/radio latency is unaffected */
    xTaskCreatePinnedToCore(lcd_anim_task, "lcd_anim", 3072, NULL, 1, NULL, 1);
    ESP_LOGI(TAG, "ST7789 240x240 EVA-02 Animated HUD initialized (%d frames)", ASUKA_HOST_FRAMES);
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
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
}

void lcd_ui_set_usb_connected(bool connected, const char *kb_serial)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    s_usb_conn = connected;
    s_kb_oryx[0] = '\0';
    s_kb_qmk[0] = '\0';
    if (connected && kb_serial && kb_serial[0]) {
        /* Expected format: "WAZaM/wOW653" or "WAZaM/wOW653+444605" */
        const char *slash = strchr(kb_serial, '/');
        const char *rev = slash ? (slash + 1) : kb_serial;
        const char *plus = strchr(rev, '+');
        if (plus) {
            size_t olen = (size_t)(plus - rev);
            if (olen >= sizeof(s_kb_oryx)) olen = sizeof(s_kb_oryx) - 1;
            memcpy(s_kb_oryx, rev, olen);
            s_kb_oryx[olen] = '\0';
            snprintf(s_kb_qmk, sizeof(s_kb_qmk), "%.6s", plus + 1);
        } else {
            snprintf(s_kb_oryx, sizeof(s_kb_oryx), "%.8s", rev);
        }
    }
    lcd_redraw_hud_locked();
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

void lcd_ui_rotate_next(void)
{
    if (!s_mutex || !s_panel) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    uint8_t next = (uint8_t)((s_rotation + 1) & 0x03);
    lcd_apply_rotation_locked(next);
    lcd_save_rotation_nvs(next);
    if (!s_eco_mode) {
        lcd_redraw_hud_locked();
    }
    xSemaphoreGive(s_mutex);
    ESP_LOGI(TAG, "Host LCD rotated to %d deg", next * 90);
}

void lcd_ui_toggle_eco(void)
{
    if (!s_mutex || !s_panel) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    bool next_eco = !s_eco_mode;
    if (next_eco) {
        /* Brief confirmation banner before sleeping LCD & backlight */
        const uint16_t c_bg = rgb565_be(10, 8, 12);
        const uint16_t c_gr = rgb565_be(64, 240, 120);
        lcd_fill_rect(0, 0, HOST_LCD_H_RES, HOST_LCD_V_RES, c_bg);
        lcd_draw_text(34, 108, "ECO MODE: ON", 2, c_gr, c_bg);
        xSemaphoreGive(s_mutex);
        vTaskDelay(pdMS_TO_TICKS(450));
        xSemaphoreTake(s_mutex, portMAX_DELAY);
        s_eco_mode = true;
        gpio_set_level(HOST_LCD_PIN_BL, 0);
        esp_lcd_panel_disp_on_off(s_panel, false);
    } else {
        s_eco_mode = false;
        esp_lcd_panel_disp_on_off(s_panel, true);
        lcd_redraw_hud_locked();
        lcd_draw_anim_frame_locked(0);
        gpio_set_level(HOST_LCD_PIN_BL, 1);
    }
    lcd_save_eco_nvs(s_eco_mode);
    xSemaphoreGive(s_mutex);
    ESP_LOGI(TAG, "Host Eco Mode -> %s", s_eco_mode ? "ON (LCD off)" : "OFF (LCD on)");
}

bool lcd_ui_is_eco(void)
{
    return s_eco_mode;
}

#else

esp_err_t lcd_ui_init(void) { return ESP_OK; }
void lcd_ui_set_mode(adapter_mode_t mode, const char *mac_str) { (void)mode; (void)mac_str; }
void lcd_ui_set_radio_connected(bool connected) { (void)connected; }
void lcd_ui_set_usb_connected(bool connected, const char *kb_serial) { (void)connected; (void)kb_serial; }
void lcd_ui_show_switching(adapter_mode_t target_mode) { (void)target_mode; }
void lcd_ui_rotate_next(void) {}
void lcd_ui_toggle_eco(void) {}
bool lcd_ui_is_eco(void) { return false; }

#endif /* CONFIG_HOST_ENABLE_LCD */
