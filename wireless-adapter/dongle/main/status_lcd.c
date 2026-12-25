#include "status_lcd.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "asuka_dongle_anim.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mini_font5x7.h"
#include "nvs.h"
#include "sdkconfig.h"
#include "wireless_hid_proto.h"

static const char *TAG = "dongle_lcd";

/* LILYGO T-Dongle-S3 ST7735S 0.96" 80x160 Portrait pinout */
#define DONGLE_LCD_SPI_HOST SPI2_HOST
#define DONGLE_LCD_PIN_RST  1
#define DONGLE_LCD_PIN_DC   2
#define DONGLE_LCD_PIN_MOSI 3
#define DONGLE_LCD_PIN_CS   4
#define DONGLE_LCD_PIN_SCLK 5
#define DONGLE_LCD_PIN_BL   38 /* Active LOW on T-Dongle-S3 */

/* Portrait 80x160: 12px top NERV header + 132px animated Asuka + 16px bottom HUD */
#define DONGLE_LCD_W        80
#define DONGLE_LCD_H        160
#define DONGLE_LCD_X_OFF    26
#define DONGLE_LCD_Y_OFF    1
#define TOP_BAR_H           12
#define ART_Y               12
#define BOT_BAR_Y           144
#define BOT_BAR_H           16

#if CONFIG_DONGLE_ENABLE_LCD

static spi_device_handle_t s_spi = NULL;
static SemaphoreHandle_t s_mutex = NULL;
static uint16_t *s_chunk_buf = NULL; /* 80 * 16 RGB565 pixels (2.5 KB) */
static char s_mac_str[20] = "--:--:--:--:--:--";
static bool s_usb = false;
static bool s_link = false;
static uint8_t s_leds = 0;
static bool s_flipped = false; /* false=0xC8 (upright), true=0x08 (180 deg) */
static volatile bool s_anim_paused = false;
static volatile bool s_sleeping = false;

static esp_partition_mmap_handle_t s_gif_mmap = 0;
static const void *s_gif_map_ptr = NULL;
static const wireless_gif_header_t *s_gif_hdr = NULL;
static const uint8_t *s_gif_pixels = NULL;
static bool s_gif_custom = false;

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
    size_t needed = sizeof(wireless_gif_header_t) +
                    (size_t)hdr->width * (size_t)hdr->height * (size_t)hdr->frames;
    if (hdr->magic == WIRELESS_GIF_MAGIC &&
        hdr->width > 0 && hdr->width <= DONGLE_LCD_W &&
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

static void lcd_cmd(uint8_t cmd)
{
    gpio_set_level(DONGLE_LCD_PIN_DC, 0);
    spi_transaction_t t = {
        .length = 8,
        .tx_buffer = &cmd,
    };
    spi_device_polling_transmit(s_spi, &t);
}

static void lcd_data(const void *data, size_t len)
{
    if (!data || len == 0) return;
    gpio_set_level(DONGLE_LCD_PIN_DC, 1);
    spi_transaction_t t = {
        .length = len * 8,
        .tx_buffer = data,
    };
    spi_device_polling_transmit(s_spi, &t);
}

static void lcd_set_window(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1)
{
    x0 += DONGLE_LCD_X_OFF;
    x1 += DONGLE_LCD_X_OFF;
    y0 += DONGLE_LCD_Y_OFF;
    y1 += DONGLE_LCD_Y_OFF;

    uint8_t col[4] = {(uint8_t)(x0 >> 8), (uint8_t)x0, (uint8_t)(x1 >> 8), (uint8_t)x1};
    uint8_t row[4] = {(uint8_t)(y0 >> 8), (uint8_t)y0, (uint8_t)(y1 >> 8), (uint8_t)y1};

    lcd_cmd(0x2A); /* CASET */
    lcd_data(col, 4);
    lcd_cmd(0x2B); /* RASET */
    lcd_data(row, 4);
    lcd_cmd(0x2C); /* RAMWR */
}

static void lcd_fill_rect(uint16_t x, uint16_t y, uint16_t w, uint16_t h, uint16_t color_be)
{
    if (!s_spi || w == 0 || h == 0) return;
    lcd_set_window(x, y, x + w - 1, y + h - 1);

    uint16_t line[DONGLE_LCD_W];
    for (uint16_t i = 0; i < w; i++) {
        line[i] = color_be;
    }
    for (uint16_t row = 0; row < h; row++) {
        lcd_data(line, w * sizeof(uint16_t));
    }
}

static void lcd_draw_text(uint16_t x, uint16_t y, const char *text, uint8_t scale,
                          uint16_t fg_be, uint16_t bg_be)
{
    if (!s_spi || !text || scale < 1) return;
    if (scale > 2) scale = 2;
    const uint16_t cw = 6 * scale;
    const uint16_t ch = 8 * scale;
    uint16_t buf[6 * 2 * 8 * 2];

    uint16_t cx = x;
    while (*text && cx + cw <= DONGLE_LCD_W) {
        const uint8_t *cols = mini_font_glyph(*text++);
        for (uint16_t py = 0; py < ch; py++) {
            uint8_t row = py / scale;
            for (uint16_t px = 0; px < cw; px++) {
                uint8_t col = px / scale;
                bool on = (col < 5 && row < 7) && ((cols[col] >> row) & 0x01);
                buf[py * cw + px] = on ? fg_be : bg_be;
            }
        }
        lcd_set_window(cx, y, cx + cw - 1, y + ch - 1);
        lcd_data(buf, (size_t)cw * ch * sizeof(uint16_t));
        cx += cw;
    }
}

static void lcd_draw_anim_frame_locked(uint8_t frame_idx)
{
    if (!s_spi || !s_chunk_buf) return;

    int src_w = ASUKA_DONGLE_W;
    int src_h = ASUKA_DONGLE_H;
    const uint16_t *pal = asuka_dongle_palette;
    const uint8_t *src = NULL;
    uint16_t total = ASUKA_DONGLE_FRAMES;

    if (s_gif_custom && s_gif_hdr && s_gif_pixels) {
        src_w = s_gif_hdr->width;
        src_h = s_gif_hdr->height;
        total = s_gif_hdr->frames;
        pal = s_gif_hdr->palette;
        src = s_gif_pixels + (size_t)(frame_idx % total) * (size_t)src_w * (size_t)src_h;
    } else {
        src = asuka_dongle_frames[frame_idx % total];
    }

    uint16_t x0 = (uint16_t)((DONGLE_LCD_W - src_w) / 2);
    uint16_t y0 = (uint16_t)(ART_Y + ((BOT_BAR_Y - ART_Y) - src_h) / 2);
    lcd_set_window(x0, y0, (uint16_t)(x0 + src_w - 1), (uint16_t)(y0 + src_h - 1));

    const int chunk_rows = 16;
    for (int row = 0; row < src_h; row += chunk_rows) {
        int rows = (row + chunk_rows <= src_h) ? chunk_rows : (src_h - row);
        int count = rows * src_w;
        const uint8_t *sptr = &src[row * src_w];
        for (int i = 0; i < count; i++) {
            s_chunk_buf[i] = pal[sptr[i]];
        }
        lcd_data(s_chunk_buf, (size_t)count * sizeof(uint16_t));
    }
}

static void lcd_anim_task(void *arg)
{
    (void)arg;
    uint8_t frame = 0;
    while (1) {
        if (s_sleeping || s_anim_paused) {
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        uint32_t delay_ms = ASUKA_DONGLE_DELAY_MS;
        if (s_mutex && xSemaphoreTake(s_mutex, pdMS_TO_TICKS(50)) == pdTRUE) {
            if (!s_anim_paused && !s_sleeping) {
                uint16_t total = (s_gif_custom && s_gif_hdr) ? s_gif_hdr->frames : ASUKA_DONGLE_FRAMES;
                delay_ms = (s_gif_custom && s_gif_hdr) ? s_gif_hdr->delay_ms : ASUKA_DONGLE_DELAY_MS;
                lcd_draw_anim_frame_locked(frame);
                frame = (uint8_t)((frame + 1) % total);
            }
            xSemaphoreGive(s_mutex);
        }
        vTaskDelay(pdMS_TO_TICKS(delay_ms));
    }
}

static void lcd_redraw_hud_locked(void)
{
    if (!s_spi) return;

    /* Evangelion Unit-02 / NERV palette */
    const uint16_t c_bg      = rgb565_be(10, 8, 12);
    const uint16_t c_crimson = rgb565_be(220, 24, 38);
    const uint16_t c_orange  = rgb565_be(255, 130, 0);
    const uint16_t c_green   = rgb565_be(64, 240, 120);
    const uint16_t c_amber   = rgb565_be(255, 200, 40);
    const uint16_t c_muted   = rgb565_be(120, 100, 100);

    /* Top compact bar (12px) */
    lcd_fill_rect(0, 0, DONGLE_LCD_W, TOP_BAR_H - 1, c_bg);
    lcd_fill_rect(0, TOP_BAR_H - 1, DONGLE_LCD_W, 1, c_crimson);
    lcd_draw_text(4, 2, "EVA-02 2.4G", 1, c_orange, c_bg);

    /* Bottom compact HUD (16px) */
    lcd_fill_rect(0, BOT_BAR_Y, DONGLE_LCD_W, 1, c_crimson);
    lcd_fill_rect(0, BOT_BAR_Y + 1, DONGLE_LCD_W, BOT_BAR_H - 1, c_bg);

    lcd_draw_text(2,  BOT_BAR_Y + 4, s_link ? "RF" : "--", 1, s_link ? c_green : c_amber, c_bg);
    lcd_draw_text(16, BOT_BAR_Y + 4, "|", 1, c_crimson, c_bg);
    lcd_draw_text(24, BOT_BAR_Y + 4, s_usb ? "USB" : "---", 1, s_usb ? c_green : c_amber, c_bg);
    lcd_draw_text(44, BOT_BAR_Y + 4, "|", 1, c_crimson, c_bg);

    bool caps = (s_leds & 0x02) != 0;
    lcd_draw_text(52, BOT_BAR_Y + 4, caps ? "CAP" : "   ", 1, caps ? c_amber : c_muted, c_bg);
}

static bool lcd_load_flip_nvs(void)
{
    nvs_handle_t h;
    uint8_t val = 0;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_u8(h, "dgl_flip", &val);
        nvs_close(h);
    }
    return val != 0;
}

static void lcd_save_flip_nvs(bool flipped)
{
    nvs_handle_t h;
    if (nvs_open("adapter", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_u8(h, "dgl_flip", flipped ? 1 : 0);
        nvs_commit(h);
        nvs_close(h);
    }
}

static void lcd_apply_orientation_locked(bool flipped)
{
    s_flipped = flipped;
    uint8_t madctl = flipped ? 0x08 : 0xC8;
    lcd_cmd(0x36);
    lcd_data(&madctl, 1);
}

esp_err_t status_lcd_init(const char *dongle_mac)
{
    s_mutex = xSemaphoreCreateMutex();
    if (!s_mutex) return ESP_ERR_NO_MEM;

    s_chunk_buf = heap_caps_malloc(DONGLE_LCD_W * 16 * sizeof(uint16_t), MALLOC_CAP_DMA);
    if (!s_chunk_buf) return ESP_ERR_NO_MEM;

    if (dongle_mac) {
        snprintf(s_mac_str, sizeof(s_mac_str), "%s", dongle_mac);
    }

    const gpio_config_t io_cfg = {
        .pin_bit_mask = (1ULL << DONGLE_LCD_PIN_DC) |
                        (1ULL << DONGLE_LCD_PIN_RST) |
                        (1ULL << DONGLE_LCD_PIN_BL),
        .mode = GPIO_MODE_OUTPUT,
    };
    ESP_ERROR_CHECK(gpio_config(&io_cfg));
    gpio_set_level(DONGLE_LCD_PIN_BL, 1); /* Backlight OFF during init */

    spi_bus_config_t buscfg = {
        .sclk_io_num = DONGLE_LCD_PIN_SCLK,
        .mosi_io_num = DONGLE_LCD_PIN_MOSI,
        .miso_io_num = -1,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = DONGLE_LCD_W * 32 * sizeof(uint16_t),
    };
    ESP_ERROR_CHECK(spi_bus_initialize(DONGLE_LCD_SPI_HOST, &buscfg, SPI_DMA_CH_AUTO));

    spi_device_interface_config_t devcfg = {
        .clock_speed_hz = 26 * 1000 * 1000,
        .mode = 0,
        .spics_io_num = DONGLE_LCD_PIN_CS,
        .queue_size = 4,
    };
    ESP_ERROR_CHECK(spi_bus_add_device(DONGLE_LCD_SPI_HOST, &devcfg, &s_spi));

    /* Hardware reset */
    gpio_set_level(DONGLE_LCD_PIN_RST, 0);
    vTaskDelay(pdMS_TO_TICKS(20));
    gpio_set_level(DONGLE_LCD_PIN_RST, 1);
    vTaskDelay(pdMS_TO_TICKS(120));

    /* ST7735S init sequence (0.96" 80x160 IPS Portrait) */
    lcd_cmd(0x01); /* SWRESET */
    vTaskDelay(pdMS_TO_TICKS(120));
    lcd_cmd(0x11); /* SLPOUT */
    vTaskDelay(pdMS_TO_TICKS(120));

    uint8_t colmod = 0x05; /* 16-bit RGB565 */
    lcd_cmd(0x3A);
    lcd_data(&colmod, 1);

    lcd_apply_orientation_locked(lcd_load_flip_nvs());

    lcd_cmd(0x21); /* INVON (IPS panel) */
    lcd_cmd(0x13); /* NORON */
    lcd_cmd(0x29); /* DISPON */

    xSemaphoreTake(s_mutex, portMAX_DELAY);
    lcd_load_custom_gif_locked();
    lcd_fill_rect(0, ART_Y, DONGLE_LCD_W, BOT_BAR_Y - ART_Y, rgb565_be(10, 8, 12));
    lcd_redraw_hud_locked();
    lcd_draw_anim_frame_locked(0);
    xSemaphoreGive(s_mutex);

    gpio_set_level(DONGLE_LCD_PIN_BL, 0); /* Backlight ON (active LOW) */

    xTaskCreatePinnedToCore(lcd_anim_task, "dongle_anim", 3072, NULL, 1, NULL, 0);
    ESP_LOGI(TAG, "ST7735 80x160 Portrait EVA-02 Animated HUD initialized (%s, %u frames)",
             s_gif_custom ? "custom ZGIF" : "built-in",
             s_gif_custom && s_gif_hdr ? s_gif_hdr->frames : ASUKA_DONGLE_FRAMES);
    return ESP_OK;
}

void status_lcd_update(bool usb_mounted, bool link_active, uint8_t led_mask)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    if (s_usb != usb_mounted || s_link != link_active || s_leds != led_mask) {
        s_usb = usb_mounted;
        s_link = link_active;
        s_leds = led_mask;
        if (!s_sleeping) {
            lcd_redraw_hud_locked();
        }
    }
    xSemaphoreGive(s_mutex);
}

void status_lcd_flip_180(void)
{
    if (!s_mutex || !s_spi) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    bool next = !s_flipped;
    lcd_apply_orientation_locked(next);
    lcd_save_flip_nvs(next);
    if (!s_sleeping) {
        lcd_fill_rect(0, ART_Y, DONGLE_LCD_W, BOT_BAR_Y - ART_Y, rgb565_be(10, 8, 12));
        lcd_redraw_hud_locked();
        lcd_draw_anim_frame_locked(0);
    }
    xSemaphoreGive(s_mutex);
    ESP_LOGI(TAG, "Dongle LCD flipped -> %s", next ? "180 deg" : "0 deg");
}

void status_lcd_set_sleep(bool sleep)
{
    if (!s_mutex || !s_spi) return;
    if (sleep == s_sleeping) return;

    xSemaphoreTake(s_mutex, portMAX_DELAY);
    if (sleep != s_sleeping) {
        if (sleep) {
            s_sleeping = true;
            gpio_set_level(DONGLE_LCD_PIN_BL, 1); /* Backlight OFF (active LOW) */
            lcd_cmd(0x28); /* DISPOFF */
            lcd_cmd(0x10); /* SLPIN */
            ESP_LOGI(TAG, "Dongle LCD -> SLEEP (backlight & panel OFF)");
        } else {
            lcd_cmd(0x11); /* SLPOUT */
            vTaskDelay(pdMS_TO_TICKS(120));
            lcd_apply_orientation_locked(s_flipped);
            lcd_cmd(0x29); /* DISPON */
            lcd_fill_rect(0, ART_Y, DONGLE_LCD_W, BOT_BAR_Y - ART_Y, rgb565_be(10, 8, 12));
            lcd_redraw_hud_locked();
            lcd_draw_anim_frame_locked(0);
            s_sleeping = false;
            gpio_set_level(DONGLE_LCD_PIN_BL, 0); /* Backlight ON (active LOW) */
            ESP_LOGI(TAG, "Dongle LCD -> AWAKE");
        }
    }
    xSemaphoreGive(s_mutex);
}

bool status_lcd_is_sleeping(void)
{
    return s_sleeping;
}

void status_lcd_pause_gif(void)
{
    s_anim_paused = true;
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    lcd_unmap_custom_gif_locked();
    xSemaphoreGive(s_mutex);
}

void status_lcd_reload_gif(void)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    lcd_load_custom_gif_locked();
    s_anim_paused = false;
    if (s_spi && !s_sleeping) {
        lcd_fill_rect(0, ART_Y, DONGLE_LCD_W, BOT_BAR_Y - ART_Y, rgb565_be(10, 8, 12));
        lcd_redraw_hud_locked();
        lcd_draw_anim_frame_locked(0);
    }
    xSemaphoreGive(s_mutex);
}

bool status_lcd_has_custom_gif(void)
{
    return s_gif_custom;
}

#else

esp_err_t status_lcd_init(const char *dongle_mac) { (void)dongle_mac; return ESP_OK; }
void status_lcd_update(bool usb_mounted, bool link_active, uint8_t led_mask)
{
    (void)usb_mounted; (void)link_active; (void)led_mask;
}
void status_lcd_flip_180(void) {}
void status_lcd_set_sleep(bool sleep) { (void)sleep; }
bool status_lcd_is_sleeping(void) { return false; }
void status_lcd_pause_gif(void) {}
void status_lcd_reload_gif(void) {}
bool status_lcd_has_custom_gif(void) { return false; }

#endif /* CONFIG_DONGLE_ENABLE_LCD */
