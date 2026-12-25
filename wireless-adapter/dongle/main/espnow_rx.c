#include "espnow_rx.h"

#include <stdio.h>
#include <string.h>
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_now.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs.h"
#include "sdkconfig.h"

static const char *TAG = "espnow_rx";

static QueueHandle_t s_report_queue = NULL;
static espnow_cmd_cb_t s_cmd_cb = NULL;
static espnow_rawhid_cb_t s_rawhid_cb = NULL;
static uint8_t s_allowed_host_mac[6] = {0};
static bool s_filter_enabled = false;
static uint8_t s_last_host_mac[6] = {0};
static uint8_t s_lmk[WIRELESS_ESPNOW_KEY_LEN] = {0};
static uint8_t s_channel = CONFIG_DONGLE_ESPNOW_CHANNEL;
static bool s_has_key = false;
static bool s_espnow_ready = false;
static bool s_has_host_peer = false;
static bool s_has_rx_seq = false;
static uint16_t s_last_rx_seq = 0;
static volatile int64_t s_last_host_pkt_us = 0;
static volatile int8_t s_last_rssi = 0;
static volatile uint32_t s_rx_dup_count = 0;
static uint16_t s_tx_seq = 0;

static void add_or_update_peer(const uint8_t mac[6])
{
    if (esp_now_is_peer_exist(mac)) {
        esp_now_del_peer(mac);
    }
    esp_now_peer_info_t peer = {0};
    memcpy(peer.peer_addr, mac, 6);
    peer.channel = s_channel;
    peer.ifidx = WIFI_IF_STA;
    if (s_has_key && !wireless_mac_is_broadcast(mac)) {
        peer.encrypt = true;
        memcpy(peer.lmk, s_lmk, WIRELESS_ESPNOW_KEY_LEN);
    } else {
        peer.encrypt = false;
    }
    esp_now_add_peer(&peer);
}

static void ensure_host_peer(const uint8_t src_mac[6])
{
    if (s_has_host_peer && memcmp(s_last_host_mac, src_mac, 6) == 0) {
        return;
    }

    add_or_update_peer(src_mac);
    memcpy(s_last_host_mac, src_mac, 6);
    s_has_host_peer = true;
}

static void push_evt(const hid_input_evt_t *evt)
{
    if (!s_report_queue || !evt) return;
    if (xQueueSend(s_report_queue, evt, 0) != pdTRUE) {
        hid_input_evt_t dropped;
        xQueueReceive(s_report_queue, &dropped, 0);
        xQueueSend(s_report_queue, evt, 0);
    }
}

static void espnow_recv_cb(const esp_now_recv_info_t *recv_info, const uint8_t *data, int len)
{
    if (!recv_info || !recv_info->src_addr || !data || len < 8) {
        return;
    }

    if (s_filter_enabled && memcmp(recv_info->src_addr, s_allowed_host_mac, 6) != 0) {
        return;
    }

    const wireless_hid_packet_t *pkt = (const wireless_hid_packet_t *)data;
    if (pkt->magic != WIRELESS_HID_MAGIC || pkt->version != WIRELESS_HID_PROTO_VER) {
        return;
    }

    bool is_std = (len == (int)sizeof(wireless_hid_packet_t));
    bool is_raw = (len == (int)sizeof(wireless_raw_hid_packet_t) && pkt->type == WIRELESS_PKT_RAW_HID);
    if (!is_std && !is_raw) {
        return;
    }

    int64_t now_us = esp_timer_get_time();
    if (s_has_rx_seq && (now_us - s_last_host_pkt_us) < 1500000LL) {
        int16_t delta = (int16_t)(pkt->seq - s_last_rx_seq);
        if (delta <= 0 && delta > -64) {
            s_rx_dup_count++;
            return;
        }
    }
    s_last_rx_seq = pkt->seq;
    s_has_rx_seq = true;
    s_last_host_pkt_us = now_us;
    if (recv_info->rx_ctrl) {
        s_last_rssi = (int8_t)recv_info->rx_ctrl->rssi;
    }

    ensure_host_peer(recv_info->src_addr);

    if (is_std) {
        if (pkt->type == WIRELESS_PKT_KBD_REPORT) {
            hid_input_evt_t evt = { .type = HID_EVT_KBD };
            evt.kbd = pkt->payload.kbd;
            push_evt(&evt);
        } else if (pkt->type == WIRELESS_PKT_MOUSE_REPORT) {
            hid_input_evt_t evt = { .type = HID_EVT_MOUSE };
            evt.mouse = pkt->payload.mouse;
            push_evt(&evt);
        } else if (pkt->type == WIRELESS_PKT_CONSUMER_REPORT) {
            hid_input_evt_t evt = { .type = HID_EVT_CONSUMER };
            evt.consumer = pkt->payload.consumer;
            push_evt(&evt);
        } else if (pkt->type == WIRELESS_PKT_CMD && s_cmd_cb) {
            s_cmd_cb((wireless_cmd_t)pkt->payload.cmd);
        }
    } else if (is_raw) {
        const wireless_raw_hid_packet_t *rpkt = (const wireless_raw_hid_packet_t *)data;
        if (s_rawhid_cb) {
            s_rawhid_cb(rpkt->data);
        }
    }
}

static void load_host_mac_filter(void)
{
    char nvs_mac[24] = {0};
    size_t nvs_len = sizeof(nvs_mac);
    nvs_handle_t h;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_str(h, "peer_mac", nvs_mac, &nvs_len) == ESP_OK &&
            wireless_parse_mac_str(nvs_mac, s_allowed_host_mac) &&
            !wireless_mac_is_zero(s_allowed_host_mac)) {
            nvs_close(h);
            s_filter_enabled = true;
            ESP_LOGI(TAG, "Host MAC filter loaded from NVS: %s", nvs_mac);
            return;
        }
        nvs_close(h);
    }

    if (wireless_parse_mac_str(CONFIG_DONGLE_HOST_MAC, s_allowed_host_mac) &&
        !wireless_mac_is_zero(s_allowed_host_mac)) {
        s_filter_enabled = true;
        ESP_LOGI(TAG, "Host MAC filter enabled: %s", CONFIG_DONGLE_HOST_MAC);
    } else {
        s_filter_enabled = false;
        memset(s_allowed_host_mac, 0, sizeof(s_allowed_host_mac));
        ESP_LOGI(TAG, "Host MAC filter disabled (accepting any valid host)");
    }
}

static void load_key_from_nvs(void)
{
    char hex[40] = {0};
    size_t len = sizeof(hex);
    nvs_handle_t h;
    s_has_key = false;
    memset(s_lmk, 0, sizeof(s_lmk));
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_str(h, "espnow_key", hex, &len) == ESP_OK &&
            wireless_parse_hex16(hex, s_lmk) &&
            !wireless_bytes_is_zero(s_lmk, WIRELESS_ESPNOW_KEY_LEN)) {
            s_has_key = true;
            ESP_LOGI(TAG, "Loaded AES-128 ESP-NOW key from NVS");
        }
        nvs_close(h);
    }
}

static void load_channel_from_nvs(void)
{
    uint8_t ch = 0;
    nvs_handle_t h;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_u8(h, "espnow_ch", &ch) == ESP_OK && ch >= 1 && ch <= 13) {
            s_channel = ch;
            ESP_LOGI(TAG, "Loaded ESP-NOW channel from NVS: %u", (unsigned)s_channel);
        }
        nvs_close(h);
    }
}

esp_err_t espnow_rx_init(QueueHandle_t report_queue,
                         espnow_cmd_cb_t cmd_cb,
                         espnow_rawhid_cb_t rawhid_cb,
                         char mac_str_out[18])
{
    s_report_queue = report_queue;
    s_cmd_cb = cmd_cb;
    s_rawhid_cb = rawhid_cb;

    load_host_mac_filter();
    load_key_from_nvs();
    load_channel_from_nvs();

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    ESP_ERROR_CHECK(esp_wifi_set_channel(s_channel, WIFI_SECOND_CHAN_NONE));

    uint8_t my_mac[6] = {0};
    ESP_ERROR_CHECK(esp_wifi_get_mac(WIFI_IF_STA, my_mac));
    if (mac_str_out) {
        snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
                 my_mac[0], my_mac[1], my_mac[2], my_mac[3], my_mac[4], my_mac[5]);
    }
    ESP_LOGI(TAG, "==========================================");
    ESP_LOGI(TAG, "DONGLE MAC: %02X:%02X:%02X:%02X:%02X:%02X (ch %u)",
             my_mac[0], my_mac[1], my_mac[2], my_mac[3], my_mac[4], my_mac[5],
             (unsigned)s_channel);
    ESP_LOGI(TAG, "==========================================");

    ESP_ERROR_CHECK(esp_now_init());
    ESP_ERROR_CHECK(esp_now_set_pmk((const uint8_t *)WIRELESS_DEFAULT_PMK));
    ESP_ERROR_CHECK(esp_now_register_recv_cb(espnow_recv_cb));

    if (s_filter_enabled) {
        ensure_host_peer(s_allowed_host_mac);
    }
    s_espnow_ready = true;
    ESP_LOGI(TAG, "ESP-NOW AES-128 encryption: %s", s_has_key ? "ON" : "OFF");
    return ESP_OK;
}

esp_err_t espnow_rx_send_leds(uint8_t led_mask)
{
    if (!s_has_host_peer) {
        return ESP_ERR_INVALID_STATE;
    }

    wireless_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_LED_REPORT,
        .seq = ++s_tx_seq,
    };
    pkt.payload.leds = led_mask;

    return esp_now_send(s_last_host_mac, (const uint8_t *)&pkt, sizeof(pkt));
}

esp_err_t espnow_rx_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    if (!data || !s_has_host_peer) {
        return ESP_ERR_INVALID_STATE;
    }

    wireless_raw_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_RAW_HID,
        .seq = ++s_tx_seq,
    };
    memcpy(pkt.data, data, WIRELESS_RAW_HID_EPSIZE);
    return esp_now_send(s_last_host_mac, (const uint8_t *)&pkt, sizeof(pkt));
}

esp_err_t espnow_rx_send_heartbeat(void)
{
    if (!s_has_host_peer) {
        return ESP_ERR_INVALID_STATE;
    }

    wireless_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_HEARTBEAT,
        .seq = ++s_tx_seq,
    };
    return esp_now_send(s_last_host_mac, (const uint8_t *)&pkt, sizeof(pkt));
}

void espnow_rx_get_peer_mac(char mac_str_out[18])
{
    if (!mac_str_out) return;
    if (s_filter_enabled) {
        snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
                 s_allowed_host_mac[0], s_allowed_host_mac[1], s_allowed_host_mac[2],
                 s_allowed_host_mac[3], s_allowed_host_mac[4], s_allowed_host_mac[5]);
    } else if (s_has_host_peer) {
        snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
                 s_last_host_mac[0], s_last_host_mac[1], s_last_host_mac[2],
                 s_last_host_mac[3], s_last_host_mac[4], s_last_host_mac[5]);
    } else {
        snprintf(mac_str_out, 18, "00:00:00:00:00:00");
    }
}

esp_err_t espnow_rx_set_peer_mac(const char *mac_str)
{
    uint8_t new_mac[6] = {0};
    if (!wireless_parse_mac_str(mac_str, new_mac)) {
        return ESP_ERR_INVALID_ARG;
    }
    char canonical[18];
    snprintf(canonical, sizeof(canonical), "%02X:%02X:%02X:%02X:%02X:%02X",
             new_mac[0], new_mac[1], new_mac[2], new_mac[3], new_mac[4], new_mac[5]);

    nvs_handle_t h;
    esp_err_t err = nvs_open("adapter", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_str(h, "peer_mac", canonical);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;

    memcpy(s_allowed_host_mac, new_mac, 6);
    s_has_rx_seq = false;
    if (wireless_mac_is_zero(new_mac)) {
        s_filter_enabled = false;
    } else {
        s_filter_enabled = true;
        ensure_host_peer(s_allowed_host_mac);
    }
    ESP_LOGI(TAG, "Updated Host MAC filter -> %s", canonical);
    return ESP_OK;
}

bool espnow_rx_is_encrypted(void)
{
    return s_has_key;
}

esp_err_t espnow_rx_set_key(const char *hex32_or_off)
{
    if (!hex32_or_off) return ESP_ERR_INVALID_ARG;
    uint8_t new_key[WIRELESS_ESPNOW_KEY_LEN] = {0};
    bool enable = false;
    if (strcmp(hex32_or_off, "OFF") == 0 || strcmp(hex32_or_off, "off") == 0) {
        enable = false;
    } else if (wireless_parse_hex16(hex32_or_off, new_key)) {
        enable = !wireless_bytes_is_zero(new_key, WIRELESS_ESPNOW_KEY_LEN);
    } else {
        return ESP_ERR_INVALID_ARG;
    }

    nvs_handle_t h;
    esp_err_t err = nvs_open("adapter", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    if (enable) {
        err = nvs_set_str(h, "espnow_key", hex32_or_off);
    } else {
        err = nvs_erase_key(h, "espnow_key");
        if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    }
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;

    memcpy(s_lmk, new_key, WIRELESS_ESPNOW_KEY_LEN);
    s_has_key = enable;
    if (s_has_host_peer) {
        add_or_update_peer(s_last_host_mac);
    } else if (s_filter_enabled) {
        add_or_update_peer(s_allowed_host_mac);
    }
    ESP_LOGI(TAG, "Updated ESP-NOW AES-128 encryption -> %s", enable ? "ON" : "OFF");
    return ESP_OK;
}

int64_t espnow_rx_get_last_rx_us(void)
{
    return s_last_host_pkt_us;
}

uint8_t espnow_rx_get_channel(void)
{
    if (!s_espnow_ready) {
        load_channel_from_nvs();
    }
    return s_channel;
}

esp_err_t espnow_rx_set_channel(uint8_t ch)
{
    if (ch < 1 || ch > 13) {
        return ESP_ERR_INVALID_ARG;
    }

    nvs_handle_t h;
    esp_err_t err = nvs_open("adapter", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "espnow_ch", ch);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;

    s_channel = ch;
    if (s_espnow_ready) {
        err = esp_wifi_set_channel(s_channel, WIFI_SECOND_CHAN_NONE);
        if (err == ESP_OK) {
            if (s_has_host_peer) {
                add_or_update_peer(s_last_host_mac);
            } else if (s_filter_enabled) {
                add_or_update_peer(s_allowed_host_mac);
            }
        }
    }
    ESP_LOGI(TAG, "Updated ESP-NOW channel -> %u", (unsigned)s_channel);
    return err;
}

int8_t espnow_rx_get_rssi(void)
{
    return s_last_rssi;
}

uint32_t espnow_rx_get_dup_count(void)
{
    return s_rx_dup_count;
}
