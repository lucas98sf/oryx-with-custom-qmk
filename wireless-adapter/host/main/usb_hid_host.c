#include "usb_hid_host.h"

#include <string.h>
#include "esp_log.h"
#include "freertos/task.h"
#include "usb/hid_host.h"
#include "usb/hid_usage_keyboard.h"
#include "usb/usb_host.h"
#include "wireless_hid_proto.h"

static const char *TAG = "usb_hid_host";

static QueueHandle_t s_report_queue = NULL;
static usb_hid_conn_cb_t s_conn_cb = NULL;
static hid_host_device_handle_t s_kbd_handle = NULL;

static void usb_host_lib_task(void *arg)
{
    (void)arg;
    while (1) {
        uint32_t event_flags = 0;
        esp_err_t err = usb_host_lib_handle_events(portMAX_DELAY, &event_flags);
        if (err == ESP_OK) {
            if (event_flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) {
                usb_host_device_free_all();
            }
        }
    }
}

static void hid_host_interface_callback(hid_host_device_handle_t hid_device_handle,
                                        const hid_host_interface_event_t event,
                                        void *arg)
{
    (void)arg;
    uint8_t data[64] = {0};
    size_t data_len = 0;

    switch (event) {
        case HID_HOST_INTERFACE_EVENT_INPUT_REPORT: {
            esp_err_t err = hid_host_device_get_raw_input_report_data(
                hid_device_handle, data, sizeof(data), &data_len);
            if (err != ESP_OK || data_len < sizeof(hid_kbd_report_t)) {
                break;
            }

            hid_kbd_report_t report;
            memcpy(&report, data, sizeof(report));

            if (s_report_queue) {
                if (xQueueSend(s_report_queue, &report, 0) != pdTRUE) {
                    /* Queue full: drop oldest to keep latency minimal */
                    hid_kbd_report_t dropped;
                    xQueueReceive(s_report_queue, &dropped, 0);
                    xQueueSend(s_report_queue, &report, 0);
                }
            }
            break;
        }

        case HID_HOST_INTERFACE_EVENT_DISCONNECTED:
            ESP_LOGI(TAG, "USB HID keyboard disconnected");
            if (s_kbd_handle == hid_device_handle) {
                s_kbd_handle = NULL;
            }
            ESP_ERROR_CHECK_WITHOUT_ABORT(hid_host_device_close(hid_device_handle));

            /* Release all keys on disconnect so host OS never sees stuck keys */
            if (s_report_queue) {
                hid_kbd_report_t empty = {0};
                xQueueSend(s_report_queue, &empty, 0);
            }
            if (s_conn_cb) {
                s_conn_cb(false);
            }
            break;

        case HID_HOST_INTERFACE_EVENT_TRANSFER_ERROR:
            ESP_LOGW(TAG, "USB HID transfer error");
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

    /* Only attach to Boot Keyboard interfaces (ignores Moonlander mouse/raw-HID/WebUSB) */
    if (dev_params.sub_class != HID_SUBCLASS_BOOT_INTERFACE ||
        dev_params.proto != HID_PROTOCOL_KEYBOARD) {
        return;
    }

    const hid_host_device_config_t dev_config = {
        .callback = hid_host_interface_callback,
        .callback_arg = NULL,
    };

    esp_err_t err = hid_host_device_open(hid_device_handle, &dev_config);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "hid_host_device_open failed: %s", esp_err_to_name(err));
        return;
    }

    /* Force standard 8-byte Boot Protocol so reports are uniform even if QMK NKRO is active */
    err = hid_class_request_set_protocol(hid_device_handle, HID_REPORT_PROTOCOL_BOOT);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "SET_PROTOCOL(BOOT) returned %s (continuing)", esp_err_to_name(err));
    }

    /* Set idle duration to 0 (report only on key state changes) */
    (void)hid_class_request_set_idle(hid_device_handle, 0, 0);

    err = hid_host_device_start(hid_device_handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "hid_host_device_start failed: %s", esp_err_to_name(err));
        hid_host_device_close(hid_device_handle);
        return;
    }

    s_kbd_handle = hid_device_handle;
    ESP_LOGI(TAG, "USB Boot Keyboard ready");
    if (s_conn_cb) {
        s_conn_cb(true);
    }
}

esp_err_t usb_hid_host_init(QueueHandle_t report_queue, usb_hid_conn_cb_t conn_cb)
{
    s_report_queue = report_queue;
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
    if (!s_kbd_handle) {
        return ESP_ERR_INVALID_STATE;
    }
    return hid_class_request_set_report(
        s_kbd_handle, HID_REPORT_TYPE_OUTPUT, 0, &led_mask, sizeof(led_mask));
}
