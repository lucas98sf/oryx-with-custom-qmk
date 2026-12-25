#include "transport.h"

#include <stdio.h>
#include <string.h>
#include "esp_bt.h"
#include "esp_hidd.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "host/ble_gap.h"
#include "host/ble_hs.h"
#include "host/ble_hs_id.h"
#include "host/ble_store.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

/* Declared in NimBLE store config (linked when CONFIG_BT_NIMBLE_NVS_PERSIST=y) */
void ble_store_config_init(void);

static const char *TAG = "ble_hid";

#define BLE_HID_REPORT_ID_KBD      1
#define BLE_HID_REPORT_ID_MOUSE    2
#define BLE_HID_REPORT_ID_CONSUMER 3
#define BLE_APPEARANCE_KEYBOARD    0x03C1

/* Composite HID Report Map: ID 1 = Keyboard (8B), ID 2 = Mouse (5B), ID 3 = Consumer Control (2B) */
static const uint8_t s_kbd_report_map[] = {
    0x05, 0x01,       /* Usage Page (Generic Desktop) */
    0x09, 0x06,       /* Usage (Keyboard) */
    0xA1, 0x01,       /* Collection (Application) */
    0x85, BLE_HID_REPORT_ID_KBD, /* Report ID (1) */
    0x05, 0x07,       /*   Usage Page (Keyboard/Keypad) */
    0x19, 0xE0,       /*   Usage Minimum (Left Control) */
    0x29, 0xE7,       /*   Usage Maximum (Right GUI) */
    0x15, 0x00,       /*   Logical Minimum (0) */
    0x25, 0x01,       /*   Logical Maximum (1) */
    0x75, 0x01,       /*   Report Size (1) */
    0x95, 0x08,       /*   Report Count (8) */
    0x81, 0x02,       /*   Input (Data, Variable, Absolute) - Modifiers */
    0x95, 0x01,       /*   Report Count (1) */
    0x75, 0x08,       /*   Report Size (8) */
    0x81, 0x01,       /*   Input (Constant) - Reserved */
    0x95, 0x05,       /*   Report Count (5) */
    0x75, 0x01,       /*   Report Size (1) */
    0x05, 0x08,       /*   Usage Page (LEDs) */
    0x19, 0x01,       /*   Usage Minimum (Num Lock) */
    0x29, 0x05,       /*   Usage Maximum (Kana) */
    0x91, 0x02,       /*   Output (Data, Variable, Absolute) - LEDs */
    0x95, 0x01,       /*   Report Count (1) */
    0x75, 0x03,       /*   Report Size (3) */
    0x91, 0x01,       /*   Output (Constant) - LED padding */
    0x95, 0x06,       /*   Report Count (6) */
    0x75, 0x08,       /*   Report Size (8) */
    0x15, 0x00,       /*   Logical Minimum (0) */
    0x25, 0x65,       /*   Logical Maximum (101) */
    0x05, 0x07,       /*   Usage Page (Keyboard/Keypad) */
    0x19, 0x00,       /*   Usage Minimum (0) */
    0x29, 0x65,       /*   Usage Maximum (101) */
    0x81, 0x00,       /*   Input (Data, Array) - 6 keycodes */
    0xC0,             /* End Collection */

    /* Mouse (5 buttons + X + Y + Wheel + AC Pan) */
    0x05, 0x01,       /* Usage Page (Generic Desktop) */
    0x09, 0x02,       /* Usage (Mouse) */
    0xA1, 0x01,       /* Collection (Application) */
    0x85, BLE_HID_REPORT_ID_MOUSE, /* Report ID (2) */
    0x09, 0x01,       /*   Usage (Pointer) */
    0xA1, 0x00,       /*   Collection (Physical) */
    0x05, 0x09,       /*     Usage Page (Buttons) */
    0x19, 0x01,       /*     Usage Minimum (1) */
    0x29, 0x05,       /*     Usage Maximum (5) */
    0x15, 0x00,       /*     Logical Minimum (0) */
    0x25, 0x01,       /*     Logical Maximum (1) */
    0x95, 0x05,       /*     Report Count (5) */
    0x75, 0x01,       /*     Report Size (1) */
    0x81, 0x02,       /*     Input (Data, Var, Abs) - Buttons */
    0x95, 0x01,       /*     Report Count (1) */
    0x75, 0x03,       /*     Report Size (3) */
    0x81, 0x01,       /*     Input (Const) - Padding */
    0x05, 0x01,       /*     Usage Page (Generic Desktop) */
    0x09, 0x30,       /*     Usage (X) */
    0x09, 0x31,       /*     Usage (Y) */
    0x09, 0x38,       /*     Usage (Wheel) */
    0x15, 0x81,       /*     Logical Minimum (-127) */
    0x25, 0x7F,       /*     Logical Maximum (127) */
    0x75, 0x08,       /*     Report Size (8) */
    0x95, 0x03,       /*     Report Count (3) */
    0x81, 0x06,       /*     Input (Data, Var, Rel) - X, Y, Wheel */
    0x05, 0x0C,       /*     Usage Page (Consumer) */
    0x0A, 0x38, 0x02, /*     Usage (AC Pan) */
    0x15, 0x81,       /*     Logical Minimum (-127) */
    0x25, 0x7F,       /*     Logical Maximum (127) */
    0x75, 0x08,       /*     Report Size (8) */
    0x95, 0x01,       /*     Report Count (1) */
    0x81, 0x06,       /*     Input (Data, Var, Rel) - Pan */
    0xC0,             /*   End Collection */
    0xC0,             /* End Collection */

    /* Consumer Control (16-bit media usage ID) */
    0x05, 0x0C,       /* Usage Page (Consumer) */
    0x09, 0x01,       /* Usage (Consumer Control) */
    0xA1, 0x01,       /* Collection (Application) */
    0x85, BLE_HID_REPORT_ID_CONSUMER, /* Report ID (3) */
    0x15, 0x00,       /*   Logical Minimum (0) */
    0x26, 0xFF, 0x03, /*   Logical Maximum (0x03FF) */
    0x19, 0x00,       /*   Usage Minimum (0) */
    0x2A, 0xFF, 0x03, /*   Usage Maximum (0x03FF) */
    0x75, 0x10,       /*   Report Size (16) */
    0x95, 0x01,       /*   Report Count (1) */
    0x81, 0x00,       /*   Input (Data, Array, Abs) */
    0xC0              /* End Collection */
};

static esp_hid_raw_report_map_t s_report_maps[] = {
    {
        .data = s_kbd_report_map,
        .len = sizeof(s_kbd_report_map),
    },
};

static char s_dev_name[24] = "Moonlander BLE 1";
static char s_serial[16] = "ML-BLE-1";
static esp_hid_device_config_t s_hid_cfg = {
    .vendor_id         = 0x3297, /* ZSA Technology Labs VID */
    .product_id        = 0x1969, /* Moonlander PID */
    .version           = 0x0100,
    .device_name       = s_dev_name,
    .manufacturer_name = "ZSA Moonlander Wireless",
    .serial_number     = s_serial,
    .report_maps       = s_report_maps,
    .report_maps_len   = 1,
};

static esp_hidd_dev_t *s_hid_dev = NULL;
static transport_callbacks_t s_cbs = {0};
static bool s_connected = false;
static bool s_ble_initialized = false;
static bool s_adv_fast_phase = true;
static bool s_ble_idle_mode = false;
static int64_t s_last_param_upd_us = 0;
static uint16_t s_conn_handle = BLE_HS_CONN_HANDLE_NONE;
static uint8_t s_slot_addr[6] = {0};

static int ble_gap_event_cb(struct ble_gap_event *event, void *arg);

static void ble_start_advertising(bool fast)
{
    struct ble_hs_adv_fields fields = {0};
    fields.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    fields.appearance = BLE_APPEARANCE_KEYBOARD;
    fields.appearance_is_present = 1;

    static const ble_uuid16_t hid_uuid = BLE_UUID16_INIT(0x1812);
    fields.uuids16 = (ble_uuid16_t *)&hid_uuid;
    fields.num_uuids16 = 1;
    fields.uuids16_is_complete = 1;

    fields.name = (uint8_t *)s_dev_name;
    fields.name_len = (uint8_t)strlen(s_dev_name);
    fields.name_is_complete = 1;

    int rc = ble_gap_adv_set_fields(&fields);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gap_adv_set_fields failed: %d", rc);
        return;
    }

    struct ble_gap_adv_params adv_params = {0};
    adv_params.conn_mode = BLE_GAP_CONN_MODE_UND;
    adv_params.disc_mode = BLE_GAP_DISC_MODE_GEN;
    int32_t duration_ms;
    if (fast) {
        adv_params.itvl_min = 0x20;    /* 32 * 0.625ms = 20ms */
        adv_params.itvl_max = 0x40;    /* 64 * 0.625ms = 40ms */
        duration_ms = 30000;
        s_adv_fast_phase = true;
    } else {
        adv_params.itvl_min = 0x0100;  /* 256 * 0.625ms = 160ms */
        adv_params.itvl_max = 0x0200;  /* 512 * 0.625ms = 320ms */
        duration_ms = BLE_HS_FOREVER;
        s_adv_fast_phase = false;
    }

    rc = ble_gap_adv_start(BLE_OWN_ADDR_RANDOM, NULL, duration_ms,
                           &adv_params, ble_gap_event_cb, NULL);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gap_adv_start failed: %d", rc);
    } else {
        ESP_LOGI(TAG, "Advertising as '%s' (%s)", s_dev_name, fast ? "FAST 20-40ms / 30s" : "SLOW 160-320ms");
    }
}

static int ble_gap_event_cb(struct ble_gap_event *event, void *arg)
{
    (void)arg;
    switch (event->type) {
        case BLE_GAP_EVENT_CONNECT:
            if (event->connect.status == 0) {
                s_conn_handle = event->connect.conn_handle;
                s_ble_idle_mode = false;
                s_last_param_upd_us = esp_timer_get_time();
                ESP_LOGI(TAG, "BLE GAP connected (handle=%u)", event->connect.conn_handle);
                /* Request low-latency connection parameters (7.5ms - 15ms) */
                struct ble_gap_upd_params upd = {
                    .itvl_min = 6,   /* 6 * 1.25ms = 7.5ms */
                    .itvl_max = 12,  /* 12 * 1.25ms = 15ms */
                    .latency = 0,
                    .supervision_timeout = 400,
                };
                ble_gap_update_params(event->connect.conn_handle, &upd);
                ble_gap_security_initiate(event->connect.conn_handle);
            } else {
                ble_start_advertising(true);
            }
            break;

        case BLE_GAP_EVENT_DISCONNECT:
            ESP_LOGI(TAG, "BLE GAP disconnected (reason=%d)", event->disconnect.reason);
            s_conn_handle = BLE_HS_CONN_HANDLE_NONE;
            s_connected = false;
            s_ble_idle_mode = false;
            if (s_cbs.on_conn_change) {
                s_cbs.on_conn_change(false);
            }
            ble_start_advertising(true);
            break;

        case BLE_GAP_EVENT_ADV_COMPLETE:
            if (s_conn_handle == BLE_HS_CONN_HANDLE_NONE) {
                ble_start_advertising(false);
            }
            break;

        case BLE_GAP_EVENT_ENC_CHANGE:
            ESP_LOGI(TAG, "BLE encryption change status=%d", event->enc_change.status);
            break;

        case BLE_GAP_EVENT_REPEAT_PAIRING: {
            struct ble_gap_conn_desc desc;
            ble_gap_conn_find(event->repeat_pairing.conn_handle, &desc);
            ble_store_util_delete_peer(&desc.peer_id_addr);
            return BLE_GAP_REPEAT_PAIRING_RETRY;
        }

        default:
            break;
    }
    return 0;
}

static void ble_hidd_event_cb(void *handler_args, esp_event_base_t base, int32_t id, void *event_data)
{
    (void)handler_args;
    (void)base;
    esp_hidd_event_t event = (esp_hidd_event_t)id;
    esp_hidd_event_data_t *param = (esp_hidd_event_data_t *)event_data;

    switch (event) {
        case ESP_HIDD_START_EVENT:
            ESP_LOGI(TAG, "HIDD service started");
            break;

        case ESP_HIDD_CONNECT_EVENT:
            ESP_LOGI(TAG, "HIDD host connected");
            s_connected = true;
            if (s_cbs.on_conn_change) {
                s_cbs.on_conn_change(true);
            }
            break;

        case ESP_HIDD_DISCONNECT_EVENT:
            ESP_LOGI(TAG, "HIDD host disconnected");
            s_connected = false;
            if (s_cbs.on_conn_change) {
                s_cbs.on_conn_change(false);
            }
            break;

        case ESP_HIDD_OUTPUT_EVENT:
            if (param && param->output.length >= 1 && s_cbs.on_led_update) {
                s_cbs.on_led_update(param->output.data[0]);
            }
            break;

        default:
            break;
    }
}

static void ble_on_reset(int reason)
{
    ESP_LOGW(TAG, "NimBLE host reset (reason=%d)", reason);
}

static void ble_on_sync(void)
{
    int rc = ble_hs_id_set_rnd(s_slot_addr);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_hs_id_set_rnd failed: %d", rc);
    }
    ble_start_advertising(true);
}

static void nimble_host_task(void *param)
{
    (void)param;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

esp_err_t transport_ble_init(adapter_mode_t slot, const transport_callbacks_t *cbs, char mac_str_out[18])
{
    if (cbs) {
        s_cbs = *cbs;
    }

    int slot_num = (slot >= ADAPTER_MODE_BLE_1 && slot <= ADAPTER_MODE_BLE_3) ? (int)slot : 1;
    snprintf(s_dev_name, sizeof(s_dev_name), "Moonlander BLE %d", slot_num);
    snprintf(s_serial, sizeof(s_serial), "ML-BLE-%d", slot_num);

    /* Derive a unique deterministic Static Random BLE Address per slot (1..3) */
    uint8_t base_mac[6] = {0};
    ESP_ERROR_CHECK(esp_read_mac(base_mac, ESP_MAC_BT));
    /* NimBLE address bytes are little-endian: s_slot_addr[5] is MSB */
    for (int i = 0; i < 6; i++) {
        s_slot_addr[i] = base_mac[5 - i];
    }
    s_slot_addr[0] ^= (uint8_t)(slot_num * 0x11);
    s_slot_addr[5] |= 0xC0; /* Required by Bluetooth Core Spec for static random addr */

    if (mac_str_out) {
        snprintf(mac_str_out, 18, "%02X:%02X:%02X:%02X:%02X:%02X",
                 s_slot_addr[5], s_slot_addr[4], s_slot_addr[3],
                 s_slot_addr[2], s_slot_addr[1], s_slot_addr[0]);
    }

    ESP_ERROR_CHECK(nimble_port_init());

    ble_hs_cfg.reset_cb = ble_on_reset;
    ble_hs_cfg.sync_cb = ble_on_sync;
    ble_hs_cfg.store_status_cb = ble_store_util_status_rr;
    ble_hs_cfg.sm_io_cap = BLE_SM_IO_CAP_NO_IO;
    ble_hs_cfg.sm_bonding = 1;
    ble_hs_cfg.sm_mitm = 0;
    ble_hs_cfg.sm_sc = 1;
    ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;

    ble_svc_gap_init();
    ble_svc_gatt_init();
    ble_svc_gap_device_name_set(s_dev_name);
    ble_svc_gap_device_appearance_set(BLE_APPEARANCE_KEYBOARD);

    ESP_ERROR_CHECK(esp_hidd_dev_init(&s_hid_cfg, ESP_HID_TRANSPORT_BLE, ble_hidd_event_cb, &s_hid_dev));
    ble_store_config_init();

    nimble_port_freertos_init(nimble_host_task);
    s_ble_initialized = true;
    ESP_LOGI(TAG, "NimBLE HID initialized for slot %d (%s)", slot_num, s_dev_name);
    return ESP_OK;
}

esp_err_t transport_ble_send(const hid_kbd_report_t *report)
{
    if (!report || !s_hid_dev || !s_connected) {
        return ESP_ERR_INVALID_STATE;
    }
    return esp_hidd_dev_input_set(
        s_hid_dev, 0, BLE_HID_REPORT_ID_KBD, (uint8_t *)report, sizeof(*report));
}

esp_err_t transport_ble_send_mouse(const wireless_mouse_report_t *report)
{
    if (!report || !s_hid_dev || !s_connected) {
        return ESP_ERR_INVALID_STATE;
    }
    return esp_hidd_dev_input_set(
        s_hid_dev, 0, BLE_HID_REPORT_ID_MOUSE, (uint8_t *)report, sizeof(*report));
}

esp_err_t transport_ble_send_consumer(uint16_t usage)
{
    if (!s_hid_dev || !s_connected) {
        return ESP_ERR_INVALID_STATE;
    }
    uint8_t data[2] = { (uint8_t)(usage & 0xFF), (uint8_t)((usage >> 8) & 0xFF) };
    return esp_hidd_dev_input_set(
        s_hid_dev, 0, BLE_HID_REPORT_ID_CONSUMER, data, sizeof(data));
}

esp_err_t transport_ble_clear_bonds(void)
{
    if (!s_ble_initialized) {
        return ESP_ERR_INVALID_STATE;
    }
    int rc = ble_store_clear();
    ESP_LOGW(TAG, "Cleared NimBLE bond store (rc=%d)", rc);
    if (s_conn_handle != BLE_HS_CONN_HANDLE_NONE) {
        ble_gap_terminate(s_conn_handle, BLE_ERR_REM_USER_CONN_TERM);
    } else {
        ble_gap_adv_stop();
        ble_start_advertising(true);
    }
    return (rc == 0) ? ESP_OK : ESP_FAIL;
}

void transport_ble_set_idle(bool idle)
{
    if (!s_ble_initialized) {
        return;
    }
    if (!s_connected || s_conn_handle == BLE_HS_CONN_HANDLE_NONE) {
        if (!idle && !s_adv_fast_phase) {
            if (ble_gap_adv_active()) {
                ble_gap_adv_stop();
            }
            ble_start_advertising(true);
        }
        return;
    }
    if (idle == s_ble_idle_mode) {
        return;
    }

    int64_t now_us = esp_timer_get_time();
    int64_t min_gap_us = idle ? 3000000LL : 1000000LL;
    if ((now_us - s_last_param_upd_us) < min_gap_us) {
        return;
    }

    struct ble_gap_upd_params upd;
    if (idle) {
        upd.itvl_min = 12;            /* 15ms */
        upd.itvl_max = 24;            /* 30ms */
        upd.latency = 15;             /* Skip up to 15 idle events */
        upd.supervision_timeout = 600;
    } else {
        upd.itvl_min = 6;             /* 7.5ms */
        upd.itvl_max = 12;            /* 15ms */
        upd.latency = 0;              /* Immediate response while typing */
        upd.supervision_timeout = 400;
    }
    int rc = ble_gap_update_params(s_conn_handle, &upd);
    if (rc == 0) {
        s_ble_idle_mode = idle;
        s_last_param_upd_us = now_us;
        ESP_LOGI(TAG, "BLE conn params -> %s (latency=%u)",
                 idle ? "IDLE ECO" : "ACTIVE LOW-LATENCY", (unsigned)upd.latency);
    } else {
        ESP_LOGW(TAG, "ble_gap_update_params(%s) failed: %d", idle ? "idle" : "active", rc);
    }
}
