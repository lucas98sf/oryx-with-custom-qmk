#include "usb_hid_host.h"

#include <string.h>
#include "esp_log.h"
#include "freertos/task.h"
#include "usb/hid_host.h"
#include "usb/hid_usage_keyboard.h"
#include "usb/usb_host.h"
#include "wireless_hid_proto.h"

static const char *TAG = "usb_hid_host";

typedef enum {
    IFACE_KIND_KBD          = 1,
    IFACE_KIND_MOUSE        = 2,
    IFACE_KIND_SHARED_MOUSE = 3, /* QMK Shared EP: Report ID 0x02 = Mouse */
} iface_kind_t;

static QueueHandle_t s_evt_queue = NULL;
static usb_hid_conn_cb_t s_conn_cb = NULL;
static hid_host_device_handle_t s_kbd_handle = NULL;
static uint8_t s_pc_led_mask = 0;
static bool s_eco_led_on = false;

static esp_err_t flush_kbd_leds(void)
{
    if (!s_kbd_handle) {
        return ESP_ERR_INVALID_STATE;
    }
    uint8_t out = (uint8_t)((s_pc_led_mask & 0x0F) | (s_eco_led_on ? 0x10 : 0x00));
    return hid_class_request_set_report(
        s_kbd_handle, HID_REPORT_TYPE_OUTPUT, 0, &out, sizeof(out));
}

static void push_evt(const hid_input_evt_t *evt)
{
    if (!s_evt_queue || !evt) return;
    if (xQueueSend(s_evt_queue, evt, 0) != pdTRUE) {
        hid_input_evt_t dropped;
        xQueueReceive(s_evt_queue, &dropped, 0);
        xQueueSend(s_evt_queue, evt, 0);
    }
}

static void usb_host_lib_task(void *arg)
{
    (void)arg;
    while (1) {
        uint32_t event_flags = 0;
        esp_err_t err = usb_host_lib_handle_events(portMAX_DELAY, &event_flags);
        if (err == ESP_OK && (event_flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS)) {
            usb_host_device_free_all();
        }
    }
}

static void hid_host_interface_callback(hid_host_device_handle_t hid_device_handle,
                                        const hid_host_interface_event_t event,
                                        void *arg)
{
    iface_kind_t kind = (iface_kind_t)(uintptr_t)arg;
    uint8_t data[64] = {0};
    size_t data_len = 0;

    switch (event) {
        case HID_HOST_INTERFACE_EVENT_INPUT_REPORT: {
            esp_err_t err = hid_host_device_get_raw_input_report_data(
                hid_device_handle, data, sizeof(data), &data_len);
            if (err != ESP_OK || data_len == 0) {
                break;
            }

            if (kind == IFACE_KIND_KBD && data_len >= sizeof(hid_kbd_report_t)) {
                hid_input_evt_t evt = { .type = HID_EVT_KBD };
                memcpy(&evt.kbd, data, sizeof(evt.kbd));
                push_evt(&evt);
            } else if (kind == IFACE_KIND_MOUSE && data_len >= 3) {
                hid_input_evt_t evt = { .type = HID_EVT_MOUSE };
                evt.mouse.buttons = data[0];
                evt.mouse.x       = (int8_t)data[1];
                evt.mouse.y       = (int8_t)data[2];
                evt.mouse.wheel   = (data_len >= 4) ? (int8_t)data[3] : 0;
                evt.mouse.pan     = (data_len >= 5) ? (int8_t)data[4] : 0;
                push_evt(&evt);
            } else if (kind == IFACE_KIND_SHARED_MOUSE) {
                /* QMK Shared Endpoint Mouse Report: Report ID 0x02 + [buttons, x, y, wheel, pan] (5..6 bytes) */
                if ((data_len == 5 || data_len == 6) && data[0] == 0x02) {
                    hid_input_evt_t evt = { .type = HID_EVT_MOUSE };
                    evt.mouse.buttons = data[1];
                    evt.mouse.x       = (int8_t)data[2];
                    evt.mouse.y       = (int8_t)data[3];
                    evt.mouse.wheel   = (int8_t)data[4];
                    evt.mouse.pan     = (data_len >= 6) ? (int8_t)data[5] : 0;
                    push_evt(&evt);
                }
            }
            break;
        }

        case HID_HOST_INTERFACE_EVENT_DISCONNECTED:
            ESP_LOGI(TAG, "USB HID interface disconnected (kind=%d)", (int)kind);
            if (s_kbd_handle == hid_device_handle) {
                s_kbd_handle = NULL;
                hid_input_evt_t empty = { .type = HID_EVT_KBD };
                push_evt(&empty);
                if (s_conn_cb) {
                    s_conn_cb(false, NULL);
                }
            }
            ESP_ERROR_CHECK_WITHOUT_ABORT(hid_host_device_close(hid_device_handle));
            break;

        case HID_HOST_INTERFACE_EVENT_TRANSFER_ERROR:
            ESP_LOGW(TAG, "USB HID transfer error (kind=%d)", (int)kind);
            break;

        default:
            break;
    }
}

static void hid_host_device_callback(hid_host_device_handle_t hid_device_handle,
                                     const hid_host_driver_event_t event,
                                     void *arg)
{
    (void)arg;
    if (event != HID_HOST_DRIVER_EVENT_CONNECTED) {
        return;
    }

    hid_host_dev_params_t dev_params = {0};
    if (hid_host_device_get_params(hid_device_handle, &dev_params) != ESP_OK) {
        ESP_LOGW(TAG, "Failed to query HID device params");
        return;
    }

    ESP_LOGI(TAG, "HID interface connected: addr=%u iface=%u subclass=%u proto=%u",
             dev_params.addr, dev_params.iface_num, dev_params.sub_class, dev_params.proto);

    iface_kind_t kind = 0;
    if (dev_params.sub_class == HID_SUBCLASS_BOOT_INTERFACE && dev_params.proto == HID_PROTOCOL_KEYBOARD) {
        kind = IFACE_KIND_KBD;
    } else if (dev_params.sub_class == HID_SUBCLASS_BOOT_INTERFACE && dev_params.proto == HID_PROTOCOL_MOUSE) {
        kind = IFACE_KIND_MOUSE;
    } else if (dev_params.sub_class == 0 && dev_params.proto == 0) {
        /* Could be QMK Shared Endpoint (Mouse Report ID 0x02) or Raw HID (ignored in callback) */
        kind = IFACE_KIND_SHARED_MOUSE;
    } else {
        return;
    }

    const hid_host_device_config_t dev_config = {
        .callback = hid_host_interface_callback,
        .callback_arg = (void *)(uintptr_t)kind,
    };

    esp_err_t err = hid_host_device_open(hid_device_handle, &dev_config);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "hid_host_device_open failed (iface=%u): %s", dev_params.iface_num, esp_err_to_name(err));
        return;
    }

    if (kind == IFACE_KIND_KBD) {
        /* Force standard 8-byte Boot Protocol so keyboard reports are uniform even if QMK NKRO is active */
        err = hid_class_request_set_protocol(hid_device_handle, HID_REPORT_PROTOCOL_BOOT);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "SET_PROTOCOL(BOOT) returned %s (continuing)", esp_err_to_name(err));
        }
        (void)hid_class_request_set_idle(hid_device_handle, 0, 0);
    }

    err = hid_host_device_start(hid_device_handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "hid_host_device_start failed (iface=%u): %s", dev_params.iface_num, esp_err_to_name(err));
        hid_host_device_close(hid_device_handle);
        return;
    }

    if (kind == IFACE_KIND_KBD) {
        s_kbd_handle = hid_device_handle;
        char serial_ascii[HID_STR_DESC_MAX_LENGTH + 1] = {0};
        hid_host_dev_info_t info = {0};
        if (hid_host_get_device_info(hid_device_handle, &info) == ESP_OK) {
            for (int i = 0; i < HID_STR_DESC_MAX_LENGTH && info.iSerialNumber[i] != 0; i++) {
                wchar_t wc = info.iSerialNumber[i];
                serial_ascii[i] = (wc >= 0x20 && wc <= 0x7E) ? (char)wc : '?';
            }
        }
        ESP_LOGI(TAG, "USB Boot Keyboard ready (serial='%s')", serial_ascii);
        if (s_eco_led_on) {
            (void)flush_kbd_leds();
        }
        if (s_conn_cb) {
            s_conn_cb(true, serial_ascii[0] ? serial_ascii : NULL);
        }
    } else {
        ESP_LOGI(TAG, "USB Mouse / Shared HID interface ready (iface=%u, kind=%d)",
                 dev_params.iface_num, (int)kind);
    }
}

esp_err_t usb_hid_host_init(QueueHandle_t report_queue, usb_hid_conn_cb_t conn_cb)
{
    s_evt_queue = report_queue;
    s_conn_cb = conn_cb;

    const usb_host_config_t host_config = {
        .skip_phy_setup = false,
        .intr_flags = ESP_INTR_FLAG_LEVEL1,
    };
    esp_err_t err = usb_host_install(&host_config);
    if (err != ESP_OK) {
        return err;
    }

    BaseType_t ok = xTaskCreatePinnedToCore(usb_host_lib_task, "usb_host_lib", 4096, NULL, 5, NULL, 0);
    if (ok != pdPASS) {
        return ESP_ERR_NO_MEM;
    }

    const hid_host_driver_config_t hid_cfg = {
        .create_background_task = true,
        .task_priority = 6,
        .stack_size = 4096,
        .core_id = 0,
        .callback = hid_host_device_callback,
        .callback_arg = NULL,
    };
    return hid_host_install(&hid_cfg);
}

esp_err_t usb_hid_host_set_leds(uint8_t led_mask)
{
    s_pc_led_mask = led_mask;
    return flush_kbd_leds();
}

esp_err_t usb_hid_host_set_eco_led(bool eco_on)
{
    s_eco_led_on = eco_on;
    return flush_kbd_leds();
}
