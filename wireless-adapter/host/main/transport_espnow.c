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
#include "sdkconfig.h"

static const char *TAG = "espnow_tx";

static uint8_t s_peer_mac[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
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
    if (!recv_info || !data || len != sizeof(wireless_hid_packet_t)) {
        return;
    }

    const wireless_hid_packet_t *pkt = (const wireless_hid_packet_t *)data;
    if (pkt->magic != WIRELESS_HID_MAGIC || pkt->version != WIRELESS_HID_PROTO_VER) {
        return;
    }

    if (pkt->type == WIRELESS_PKT_LED_REPORT && s_cbs.on_led_update) {
        s_cbs.on_led_update(pkt->payload.leds);
    }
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

    if (!wireless_parse_mac_str(CONFIG_HOST_DONGLE_MAC, s_peer_mac)) {
        ESP_LOGW(TAG, "Invalid CONFIG_HOST_DONGLE_MAC '%s', falling back to broadcast",
                 CONFIG_HOST_DONGLE_MAC);
        memset(s_peer_mac, 0xFF, sizeof(s_peer_mac));
    }

    ESP_ERROR_CHECK(esp_now_init());
    ESP_ERROR_CHECK(esp_now_register_send_cb(espnow_send_cb));
    ESP_ERROR_CHECK(esp_now_register_recv_cb(espnow_recv_cb));

    esp_now_peer_info_t peer = {0};
    memcpy(peer.peer_addr, s_peer_mac, 6);
    peer.channel = CONFIG_HOST_ESPNOW_CHANNEL;
    peer.ifidx = WIFI_IF_STA;
    peer.encrypt = false;
    ESP_ERROR_CHECK(esp_now_add_peer(&peer));

    ESP_LOGI(TAG, "ESP-NOW peer configured: %02X:%02X:%02X:%02X:%02X:%02X",
             s_peer_mac[0], s_peer_mac[1], s_peer_mac[2],
             s_peer_mac[3], s_peer_mac[4], s_peer_mac[5]);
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
