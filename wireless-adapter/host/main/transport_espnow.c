#include "transport.h"

#include <stdio.h>
#include <string.h>
#include "esp_bt.h"
#include "esp_event.h"
#include "esp_idf_version.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_now.h"
#include "esp_wifi.h"
#include "nvs.h"
#include "sdkconfig.h"

static const char *TAG = "espnow_tx";

static uint8_t s_peer_mac[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
static uint8_t s_lmk[WIRELESS_ESPNOW_KEY_LEN] = {0};
static bool s_has_key = false;
static bool s_espnow_ready = false;
static transport_callbacks_t s_cbs = {0};
static uint16_t s_seq = 0;
static bool s_link_ok = false;

#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 5, 0)
static void espnow_send_cb(const wifi_tx_info_t *tx_info, esp_now_send_status_t status)
{
    (void)tx_info;
#else
static void espnow_send_cb(const uint8_t *mac_addr, esp_now_send_status_t status)
{
    (void)mac_addr;
#endif
    bool ok = (status == ESP_NOW_SEND_SUCCESS);
    if (ok != s_link_ok) {
        s_link_ok = ok;
        if (s_cbs.on_conn_change) {
            s_cbs.on_conn_change(ok);
        }
    }
}

static void espnow_recv_cb(const esp_now_recv_info_t *recv_info, const uint8_t *data, int len)
{
    if (!recv_info || !data || len < 8) {
        return;
    }

    const wireless_hid_packet_t *pkt = (const wireless_hid_packet_t *)data;
    if (pkt->magic != WIRELESS_HID_MAGIC || pkt->version != WIRELESS_HID_PROTO_VER) {
        return;
    }

    if (recv_info->rx_ctrl && s_cbs.on_rssi_update) {
        s_cbs.on_rssi_update((int8_t)recv_info->rx_ctrl->rssi);
    }

    if (!s_link_ok) {
        s_link_ok = true;
        if (s_cbs.on_conn_change) {
            s_cbs.on_conn_change(true);
        }
    }

    if (len == (int)sizeof(wireless_hid_packet_t)) {
        if (pkt->type == WIRELESS_PKT_LED_REPORT && s_cbs.on_led_update) {
            s_cbs.on_led_update(pkt->payload.leds);
        }
    } else if (len == (int)sizeof(wireless_raw_hid_packet_t) && pkt->type == WIRELESS_PKT_RAW_HID) {
        const wireless_raw_hid_packet_t *rpkt = (const wireless_raw_hid_packet_t *)data;
        if (s_cbs.on_raw_hid_rx) {
            s_cbs.on_raw_hid_rx(rpkt->data);
        }
    }
}

static void load_peer_mac_from_nvs_or_kconfig(uint8_t out_mac[6])
{
    char nvs_mac[24] = {0};
    size_t nvs_len = sizeof(nvs_mac);
    nvs_handle_t h;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_str(h, "peer_mac", nvs_mac, &nvs_len) == ESP_OK &&
            wireless_parse_mac_str(nvs_mac, out_mac) &&
            !wireless_mac_is_zero(out_mac)) {
            nvs_close(h);
            ESP_LOGI(TAG, "Loaded paired Dongle MAC from NVS: %s", nvs_mac);
            return;
        }
        nvs_close(h);
    }

    if (!wireless_parse_mac_str(CONFIG_HOST_DONGLE_MAC, out_mac) || wireless_mac_is_zero(out_mac)) {
        ESP_LOGW(TAG, "Invalid CONFIG_HOST_DONGLE_MAC '%s', falling back to broadcast",
                 CONFIG_HOST_DONGLE_MAC);
        memset(out_mac, 0xFF, 6);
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

static esp_err_t apply_peer_config(void)
{
    if (esp_now_is_peer_exist(s_peer_mac)) {
        esp_now_del_peer(s_peer_mac);
    }
    esp_now_peer_info_t peer = {0};
    memcpy(peer.peer_addr, s_peer_mac, 6);
    peer.channel = CONFIG_HOST_ESPNOW_CHANNEL;
    peer.ifidx = WIFI_IF_STA;
    if (s_has_key && !wireless_mac_is_broadcast(s_peer_mac)) {
        peer.encrypt = true;
        memcpy(peer.lmk, s_lmk, WIRELESS_ESPNOW_KEY_LEN);
    } else {
        peer.encrypt = false;
    }
    return esp_now_add_peer(&peer);
}

esp_err_t transport_espnow_init(const transport_callbacks_t *cbs, char mac_str_out[18])
{
    if (cbs) {
        s_cbs = *cbs;
    }

    /* Free Bluetooth controller memory completely when running in 2.4GHz mode */
    ESP_ERROR_CHECK_WITHOUT_ABORT(esp_bt_controller_mem_release(ESP_BT_MODE_BTDM));

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());

    /* Disable Wi-Fi modem sleep for minimum keystroke latency */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    ESP_ERROR_CHECK(esp_wifi_set_channel(CONFIG_HOST_ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE));

    uint8_t my_mac[6] = {0};
    ESP_ERROR_CHECK(esp_wifi_get_mac(WIFI_IF_STA, my_mac));
    if (mac_str_out) {
        snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
                 my_mac[0], my_mac[1], my_mac[2], my_mac[3], my_mac[4], my_mac[5]);
    }
    ESP_LOGI(TAG, "Host Wi-Fi STA MAC: %02X:%02X:%02X:%02X:%02X:%02X (ch %d)",
             my_mac[0], my_mac[1], my_mac[2], my_mac[3], my_mac[4], my_mac[5],
             CONFIG_HOST_ESPNOW_CHANNEL);

    load_peer_mac_from_nvs_or_kconfig(s_peer_mac);
    load_key_from_nvs();

    ESP_ERROR_CHECK(esp_now_init());
    ESP_ERROR_CHECK(esp_now_set_pmk((const uint8_t *)WIRELESS_DEFAULT_PMK));
    ESP_ERROR_CHECK(esp_now_register_send_cb(espnow_send_cb));
    ESP_ERROR_CHECK(esp_now_register_recv_cb(espnow_recv_cb));

    ESP_ERROR_CHECK(apply_peer_config());
    s_espnow_ready = true;

    ESP_LOGI(TAG, "ESP-NOW peer configured: %02X:%02X:%02X:%02X:%02X:%02X (AES-128=%s)",
             s_peer_mac[0], s_peer_mac[1], s_peer_mac[2],
             s_peer_mac[3], s_peer_mac[4], s_peer_mac[5],
             (s_has_key && !wireless_mac_is_broadcast(s_peer_mac)) ? "ON" : "OFF");
    return ESP_OK;
}

esp_err_t transport_espnow_send(const hid_kbd_report_t *report)
{
    if (!report) {
        return ESP_ERR_INVALID_ARG;
    }

    wireless_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_KBD_REPORT,
        .seq = ++s_seq,
    };
    pkt.payload.kbd = *report;

    esp_err_t err = esp_now_send(s_peer_mac, (const uint8_t *)&pkt, sizeof(pkt));
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "esp_now_send failed: %s", esp_err_to_name(err));
    }
    return err;
}

esp_err_t transport_espnow_send_mouse(const wireless_mouse_report_t *report)
{
    if (!report) {
        return ESP_ERR_INVALID_ARG;
    }

    wireless_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_MOUSE_REPORT,
        .seq = ++s_seq,
    };
    pkt.payload.mouse = *report;

    return esp_now_send(s_peer_mac, (const uint8_t *)&pkt, sizeof(pkt));
}

esp_err_t transport_espnow_send_consumer(uint16_t usage)
{
    wireless_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_CONSUMER_REPORT,
        .seq = ++s_seq,
    };
    pkt.payload.consumer = usage;

    return esp_now_send(s_peer_mac, (const uint8_t *)&pkt, sizeof(pkt));
}

esp_err_t transport_espnow_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    if (!data || !s_espnow_ready) {
        return ESP_ERR_INVALID_STATE;
    }

    wireless_raw_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_RAW_HID,
        .seq = ++s_seq,
    };
    memcpy(pkt.data, data, WIRELESS_RAW_HID_EPSIZE);
    return esp_now_send(s_peer_mac, (const uint8_t *)&pkt, sizeof(pkt));
}

esp_err_t transport_espnow_send_cmd(wireless_cmd_t cmd)
{
    wireless_hid_packet_t pkt = {
        .magic = WIRELESS_HID_MAGIC,
        .version = WIRELESS_HID_PROTO_VER,
        .type = WIRELESS_PKT_CMD,
        .seq = ++s_seq,
    };
    pkt.payload.cmd = (uint8_t)cmd;

    esp_err_t err = esp_now_send(s_peer_mac, (const uint8_t *)&pkt, sizeof(pkt));
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "esp_now_send_cmd(%u) failed: %s", (unsigned)cmd, esp_err_to_name(err));
    }
    return err;
}

void transport_espnow_get_peer_mac(char mac_str_out[18])
{
    if (!mac_str_out) return;
    snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
             s_peer_mac[0], s_peer_mac[1], s_peer_mac[2],
             s_peer_mac[3], s_peer_mac[4], s_peer_mac[5]);
}

esp_err_t transport_espnow_set_peer_mac(const char *mac_str)
{
    uint8_t new_mac[6] = {0};
    if (!wireless_parse_mac_str(mac_str, new_mac) || wireless_mac_is_zero(new_mac)) {
        return ESP_ERR_INVALID_ARG;
    }

    char canonical[18];
    snprintf(canonical, sizeof(canonical), "%02X:%02X:%02X:%02X:%02X:%02X",
             new_mac[0], new_mac[1], new_mac[2], new_mac[3], new_mac[4], new_mac[5]);

    nvs_handle_t h;
    esp_err_t err = nvs_open("adapter", NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_set_str(h, "peer_mac", canonical);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    if (err != ESP_OK) {
        return err;
    }

    if (s_espnow_ready) {
        esp_now_del_peer(s_peer_mac);
        memcpy(s_peer_mac, new_mac, 6);
        err = apply_peer_config();
    } else {
        memcpy(s_peer_mac, new_mac, 6);
    }
    ESP_LOGI(TAG, "Updated paired Dongle MAC -> %s", canonical);
    return err;
}

bool transport_espnow_is_encrypted(void)
{
    return s_has_key && !wireless_mac_is_broadcast(s_peer_mac);
}

esp_err_t transport_espnow_set_key(const char *hex32_or_off)
{
    if (!hex32_or_off) {
        return ESP_ERR_INVALID_ARG;
    }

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
    if (s_espnow_ready) {
        err = apply_peer_config();
    }
    ESP_LOGI(TAG, "Updated ESP-NOW AES-128 encryption -> %s", enable ? "ON" : "OFF");
    return err;
}
