#include "serial_console.h"

#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "class/cdc/cdc_device.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_rom_crc.h"
#include "esp_system.h"
#include "espnow_rx.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/base64.h"
#include "status_lcd.h"
#include "wireless_hid_proto.h"

static const char *TAG = "dongle_cli";

#define CLI_LINE_MAX   1536
#define GIF_SECTOR_SZ  4096

static char s_own_mac[18] = "00:00:00:00:00:00";
static const esp_partition_t *s_gif_part = NULL;
static bool s_gif_active = false;
static uint32_t s_gif_expected_len = 0;
static uint32_t s_gif_expected_crc = 0;
static uint32_t s_gif_written = 0;

static void reply_line(const char *line)
{
    if (!tud_cdc_connected()) return;
    size_t len = strlen(line);
    size_t off = 0;
    while (off < len) {
        uint32_t avail = tud_cdc_write_available();
        if (avail == 0) {
            tud_cdc_write_flush();
            vTaskDelay(pdMS_TO_TICKS(2));
            continue;
        }
        uint32_t chunk = (len - off > avail) ? avail : (uint32_t)(len - off);
        tud_cdc_write(line + off, chunk);
        off += chunk;
    }
    tud_cdc_write("\r\n", 2);
    tud_cdc_write_flush();
}

static uint32_t compute_partition_crc32(const esp_partition_t *part, uint32_t len)
{
    uint8_t buf[512];
    uint32_t crc = 0;
    uint32_t off = 0;
    while (off < len) {
        uint32_t chunk = (len - off > sizeof(buf)) ? sizeof(buf) : (len - off);
        if (esp_partition_read(part, off, buf, chunk) != ESP_OK) {
            return 0;
        }
        crc = esp_rom_crc32_le(crc, buf, chunk);
        off += chunk;
    }
    return crc;
}

static void handle_cmd(char *line)
{
    if (!line || !line[0]) return;

    if (strcmp(line, "PING") == 0) {
        reply_line("OK PONG");
    } else if (strcmp(line, "INFO") == 0) {
        char peer[18] = "00:00:00:00:00:00";
        espnow_rx_get_peer_mac(peer);
        uint32_t max_gif = s_gif_part ? s_gif_part->size : 0;
        char resp[256];
        snprintf(resp, sizeof(resp),
                 "OK {\"role\":\"dongle\",\"mode\":\"2.4GHz\",\"mac\":\"%s\",\"peer\":\"%s\","
                 "\"custom_gif\":%s,\"gif_max\":%u,\"w\":80,\"h\":132}",
                 s_own_mac, peer,
                 status_lcd_has_custom_gif() ? "true" : "false",
                 (unsigned)max_gif);
        reply_line(resp);
    } else if (strncmp(line, "SET_PEER ", 9) == 0) {
        const char *mac = line + 9;
        esp_err_t err = espnow_rx_set_peer_mac(mac);
        if (err == ESP_OK) {
            char resp[64];
            snprintf(resp, sizeof(resp), "OK PEER %s", mac);
            reply_line(resp);
        } else {
            reply_line("ERR INVALID_MAC");
        }
    } else if (strcmp(line, "GIF_CLEAR") == 0) {
        if (!s_gif_part) {
            reply_line("ERR NO_PART");
            return;
        }
        s_gif_active = false;
        status_lcd_pause_gif();
        esp_err_t err = esp_partition_erase_range(s_gif_part, 0, GIF_SECTOR_SZ);
        status_lcd_reload_gif();
        reply_line(err == ESP_OK ? "OK GIF_CLEAR" : "ERR ERASE");
    } else if (strncmp(line, "GIF_BEGIN ", 10) == 0) {
        if (!s_gif_part) {
            reply_line("ERR NO_PART");
            return;
        }
        unsigned long total = 0;
        unsigned long crc = 0;
        if (sscanf(line + 10, "%lu %lx", &total, &crc) != 2 ||
            total <= sizeof(wireless_gif_header_t) ||
            total > s_gif_part->size) {
            reply_line("ERR BAD_ARGS");
            return;
        }
        status_lcd_pause_gif();
        uint32_t erase_len = (uint32_t)(((total + GIF_SECTOR_SZ - 1) / GIF_SECTOR_SZ) * GIF_SECTOR_SZ);
        if (erase_len > s_gif_part->size) erase_len = s_gif_part->size;
        esp_err_t err = esp_partition_erase_range(s_gif_part, 0, erase_len);
        if (err != ESP_OK) {
            status_lcd_reload_gif();
            reply_line("ERR ERASE");
            return;
        }
        s_gif_expected_len = (uint32_t)total;
        s_gif_expected_crc = (uint32_t)crc;
        s_gif_written = 0;
        s_gif_active = true;
        reply_line("OK GIF_BEGIN");
    } else if (strncmp(line, "GIF_DATA ", 9) == 0) {
        if (!s_gif_active || !s_gif_part) {
            reply_line("ERR NO_SESSION");
            return;
        }
        const char *b64 = line + 9;
        size_t b64_len = strlen(b64);
        uint8_t dec[1024];
        size_t out_len = 0;
        int rc = mbedtls_base64_decode(dec, sizeof(dec), &out_len, (const unsigned char *)b64, b64_len);
        if (rc != 0 || out_len == 0 || (s_gif_written + out_len) > s_gif_expected_len) {
            reply_line("ERR B64");
            return;
        }
        if (esp_partition_write(s_gif_part, s_gif_written, dec, out_len) != ESP_OK) {
            s_gif_active = false;
            reply_line("ERR WRITE");
            return;
        }
        s_gif_written += (uint32_t)out_len;
        char resp[48];
        snprintf(resp, sizeof(resp), "OK %u", (unsigned)s_gif_written);
        reply_line(resp);
    } else if (strcmp(line, "GIF_END") == 0) {
        if (!s_gif_active || !s_gif_part) {
            reply_line("ERR NO_SESSION");
            return;
        }
        s_gif_active = false;
        if (s_gif_written != s_gif_expected_len) {
            esp_partition_erase_range(s_gif_part, 0, GIF_SECTOR_SZ);
            status_lcd_reload_gif();
            reply_line("ERR LEN_MISMATCH");
            return;
        }
        uint32_t actual = compute_partition_crc32(s_gif_part, s_gif_expected_len);
        if (actual != s_gif_expected_crc) {
            esp_partition_erase_range(s_gif_part, 0, GIF_SECTOR_SZ);
            status_lcd_reload_gif();
            char resp[64];
            snprintf(resp, sizeof(resp), "ERR CRC %08X!=%08X", (unsigned)actual, (unsigned)s_gif_expected_crc);
            reply_line(resp);
            return;
        }
        status_lcd_reload_gif();
        reply_line("OK GIF_END");
    } else if (strcmp(line, "REBOOT") == 0) {
        reply_line("OK REBOOT");
        vTaskDelay(pdMS_TO_TICKS(150));
        esp_restart();
    } else {
        reply_line("ERR UNKNOWN");
    }
}

static void serial_console_task(void *arg)
{
    (void)arg;
    static char line[CLI_LINE_MAX];
    size_t pos = 0;
    uint8_t rx[128];

    while (1) {
        if (tud_cdc_available()) {
            uint32_t n = tud_cdc_read(rx, sizeof(rx));
            for (uint32_t i = 0; i < n; i++) {
                uint8_t ch = rx[i];
                if (ch == '\r' || ch == '\n') {
                    if (pos > 0) {
                        line[pos] = '\0';
                        handle_cmd(line);
                        pos = 0;
                    }
                } else if (pos < sizeof(line) - 1) {
                    line[pos++] = (char)ch;
                }
            }
        } else {
            vTaskDelay(pdMS_TO_TICKS(10));
        }
    }
}

esp_err_t serial_console_start(const char *own_mac)
{
    if (own_mac) {
        snprintf(s_own_mac, sizeof(s_own_mac), "%s", own_mac);
    }
    s_gif_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "gif_data");
    if (!s_gif_part) {
        ESP_LOGW(TAG, "gif_data partition not found");
    }

    BaseType_t ok = xTaskCreatePinnedToCore(serial_console_task, "dongle_cli", 6144, NULL, 2, NULL, 0);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}
