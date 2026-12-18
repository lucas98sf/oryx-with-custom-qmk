#include "espnow_rx.h"

#include <stdio.h>
#include <string.h>
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_now.h"
#include "esp_wifi.h"
#include "sdkconfig.h"

static const char *TAG = "espnow_rx";

static QueueHandle_t s_report_queue = NULL;
static espnow_cmd_cb_t s_cmd_cb = NULL;
static uint8_t s_allowed_host_mac[6] = {0};
static bool s_filter_enabled = false;
static uint8_t s_last_host_mac[6] = {0};
static bool s_has_host_peer = false;
static uint16_t s_led_seq = 0;

static void ensure_host_peer(const uint8_t src_mac[6])
{
    if (s_has_host_peer && memcmp(s_last_host_mac, src_mac, 6) == 0) {
        return;
    }

    if (!esp_now_is_peer_exist(src_mac)) {
        esp_now_peer_info_t peer = {0};
        memcpy(peer.peer_addr, src_mac, 6);
        peer.channel = CONFIG_DONGLE_ESPNOW_CHANNEL;
        peer.ifidx = WIFI_IF_STA;
        peer.encrypt = false;
        esp_now_add_peer(&peer);
    }

    memcpy(s_last_host_mac, src_mac, 6);
    s_has_host_peer = true;
}

static void espnow_recv_cb(const esp_now_recv_info_t *recv_info, const uint8_t *data, int len)
{
    if (!recv_info || !recv_info->src_addr || !data || len != sizeof(wireless_hid_packet_t)) {
        return;
    }

    if (s_filter_enabled && memcmp(recv_info->src_addr, s_allowed_host_mac, 6) != 0) {
        return;
    }

    const wireless_hid_packet_t *pkt = (const wireless_hid_packet_t *)data;
    if (pkt->magic != WIRELESS_HID_MAGIC || pkt->version != WIRELESS_HID_PROTO_VER) {
        return;
    }

    ensure_host_peer(recv_info->src_addr);

    if ((pkt->type == WIRELESS_PKT_KBD_REPORT || pkt->type == WIRELESS_PKT_MOUSE_REPORT) && s_report_queue) {
        hid_input_evt_t evt = {0};
        if (pkt->type == WIRELESS_PKT_KBD_REPORT) {
            evt.type = HID_EVT_KBD;
            evt.kbd = pkt->payload.kbd;
        } else {
            evt.type = HID_EVT_MOUSE;
            evt.mouse = pkt->payload.mouse;
        }
        if (xQueueSend(s_report_queue, &evt, 0) != pdTRUE) {
            hid_input_evt_t dropped;
            xQueueReceive(s_report_queue, &dropped, 0);
            xQueueSend(s_report_queue, &evt, 0);
        }
    } else if (pkt->type == WIRELESS_PKT_CMD && s_cmd_cb) {
        s_cmd_cb((wireless_cmd_t)pkt->payload.cmd);
    }
}

esp_err_t espnow_rx_init(QueueHandle_t report_queue, espnow_cmd_cb_t cmd_cb, char mac_str_out[18])
{
    s_report_queue = report_queue;
    s_cmd_cb = cmd_cb;

    if (wireless_parse_mac_str(CONFIG_DONGLE_HOST_MAC, s_allowed_host_mac) &&
        !wireless_mac_is_zero(s_allowed_host_mac)) {
        s_filter_enabled = true;
        ESP_LOGI(TAG, "Host MAC filter enabled: %s", CONFIG_DONGLE_HOST_MAC);
    } else {
        s_filter_enabled = false;
        ESP_LOGI(TAG, "Host MAC filter disabled (accepting any valid host)");
    }

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    ESP_ERROR_CHECK(esp_wifi_set_channel(CONFIG_DONGLE_ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE));

    uint8_t my_mac[6] = {0};
    ESP_ERROR_CHECK(esp_wifi_get_mac(WIFI_IF_STA, my_mac));
    if (mac_str_out) {
        snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
                 my_mac[0], my_mac[1], my_mac[2], my_mac[3], my_mac[4], my_mac[5]);
    }
    ESP_LOGI(TAG, "==========================================");
    ESP_LOGI(TAG, "DONGLE MAC: %02X:%02X:%02X:%02X:%02X:%02X (ch %d)",
             my_mac[0], my_mac[1], my_mac[2], my_mac[3], my_mac[4], my_mac[5],
             CONFIG_DONGLE_ESPNOW_CHANNEL);
    ESP_LOGI(TAG, "==========================================");

    ESP_ERROR_CHECK(esp_now_init());
    ESP_ERROR_CHECK(esp_now_register_recv_cb(espnow_recv_cb));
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
        .seq = ++s_led_seq,
    };
    pkt.payload.leds = led_mask;

    return esp_now_send(s_last_host_mac, (const uint8_t *)&pkt, sizeof(pkt));
}
