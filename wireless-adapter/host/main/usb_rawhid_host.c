#include "usb_rawhid_host.h"

#include <stdbool.h>
#include <string.h>
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "usb/usb_helpers.h"
#include "usb/usb_host.h"

static const char *TAG = "usb_rawhid";

static usb_rawhid_rx_cb_t s_rx_cb = NULL;
static usb_host_client_handle_t s_client_hdl = NULL;
static usb_device_handle_t s_dev_hdl = NULL;
static uint8_t s_iface_num = 0;
static uint8_t s_ep_in = 0;
static uint8_t s_ep_out = 0;
static usb_transfer_t *s_in_xfer = NULL;
static usb_transfer_t *s_out_xfer = NULL;
static SemaphoreHandle_t s_out_mutex = NULL;
static SemaphoreHandle_t s_out_done = NULL;
static QueueHandle_t s_out_queue = NULL;
static volatile bool s_ready = false;
static volatile bool s_probe_pending = false;

static void in_xfer_cb(usb_transfer_t *xfer)
{
    if (!xfer) return;
    if (xfer->status == USB_TRANSFER_STATUS_COMPLETED &&
        xfer->actual_num_bytes > 0 && s_rx_cb) {
        uint8_t pkt[WIRELESS_RAW_HID_EPSIZE] = {0};
        size_t copy_len = (size_t)xfer->actual_num_bytes;
        if (copy_len > WIRELESS_RAW_HID_EPSIZE) copy_len = WIRELESS_RAW_HID_EPSIZE;
        memcpy(pkt, xfer->data_buffer, copy_len);
        s_rx_cb(pkt);
    }

    if (s_ready &&
        xfer->status != USB_TRANSFER_STATUS_NO_DEVICE &&
        xfer->status != USB_TRANSFER_STATUS_CANCELED) {
        xfer->num_bytes = WIRELESS_RAW_HID_EPSIZE;
        esp_err_t err = usb_host_transfer_submit(xfer);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "Raw HID IN resubmit failed: %s", esp_err_to_name(err));
        }
    }
}

static void out_xfer_cb(usb_transfer_t *xfer)
{
    (void)xfer;
    if (s_out_done) {
        xSemaphoreGive(s_out_done);
    }
}

static void close_rawhid_device(void)
{
    s_ready = false;
    s_probe_pending = false;
    if (s_in_xfer) {
        usb_host_transfer_free(s_in_xfer);
        s_in_xfer = NULL;
    }
    if (s_out_xfer) {
        usb_host_transfer_free(s_out_xfer);
        s_out_xfer = NULL;
    }
    if (s_dev_hdl) {
        usb_host_interface_release(s_client_hdl, s_dev_hdl, s_iface_num);
        usb_host_device_close(s_client_hdl, s_dev_hdl);
        s_dev_hdl = NULL;
    }
    s_ep_in = 0;
    s_ep_out = 0;
}

static bool find_rawhid_interface(const usb_config_desc_t *cfg,
                                  uint8_t *out_iface,
                                  uint8_t *out_ep_in,
                                  uint8_t *out_ep_out)
{
    if (!cfg) return false;
    int offset = 0;
    const usb_standard_desc_t *cur = (const usb_standard_desc_t *)cfg;

    uint8_t cur_iface = 0;
    bool in_candidate = false;
    uint8_t ep_in = 0;
    uint8_t ep_out = 0;

    while ((cur = usb_parse_next_descriptor(cur, cfg->wTotalLength, &offset)) != NULL) {
        if (cur->bDescriptorType == USB_B_DESCRIPTOR_TYPE_INTERFACE) {
            if (in_candidate && ep_in && ep_out) {
                *out_iface = cur_iface;
                *out_ep_in = ep_in;
                *out_ep_out = ep_out;
                return true;
            }
            const usb_intf_desc_t *intf = (const usb_intf_desc_t *)cur;
            in_candidate = (intf->bInterfaceClass == 0x03 &&
                            intf->bInterfaceSubClass == 0x00 &&
                            intf->bInterfaceProtocol == 0x00 &&
                            intf->bNumEndpoints >= 2);
            cur_iface = intf->bInterfaceNumber;
            ep_in = 0;
            ep_out = 0;
        } else if (cur->bDescriptorType == USB_B_DESCRIPTOR_TYPE_ENDPOINT && in_candidate) {
            const usb_ep_desc_t *ep = (const usb_ep_desc_t *)cur;
            uint8_t xfer_type = ep->bmAttributes & 0x03;
            if (xfer_type == 0x03 && ep->wMaxPacketSize == WIRELESS_RAW_HID_EPSIZE) {
                if (ep->bEndpointAddress & 0x80) {
                    ep_in = ep->bEndpointAddress;
                } else {
                    ep_out = ep->bEndpointAddress;
                }
            }
        }
    }

    if (in_candidate && ep_in && ep_out) {
        *out_iface = cur_iface;
        *out_ep_in = ep_in;
        *out_ep_out = ep_out;
        return true;
    }
    return false;
}

static void handle_new_dev(uint8_t dev_addr)
{
    if (s_dev_hdl) {
        return; /* Already attached to a Raw HID device */
    }

    usb_device_handle_t dev_hdl = NULL;
    if (usb_host_device_open(s_client_hdl, dev_addr, &dev_hdl) != ESP_OK) {
        return;
    }

    const usb_config_desc_t *cfg = NULL;
    if (usb_host_get_active_config_descriptor(dev_hdl, &cfg) != ESP_OK || !cfg) {
        usb_host_device_close(s_client_hdl, dev_hdl);
        return;
    }

    uint8_t iface = 0, ep_in = 0, ep_out = 0;
    if (!find_rawhid_interface(cfg, &iface, &ep_in, &ep_out)) {
        usb_host_device_close(s_client_hdl, dev_hdl);
        return;
    }

    esp_err_t err = usb_host_interface_claim(s_client_hdl, dev_hdl, iface, 0);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Failed to claim Raw HID iface %u: %s", iface, esp_err_to_name(err));
        usb_host_device_close(s_client_hdl, dev_hdl);
        return;
    }

    err = usb_host_transfer_alloc(WIRELESS_RAW_HID_EPSIZE, 0, &s_in_xfer);
    if (err != ESP_OK || !s_in_xfer) {
        usb_host_interface_release(s_client_hdl, dev_hdl, iface);
        usb_host_device_close(s_client_hdl, dev_hdl);
        return;
    }
    err = usb_host_transfer_alloc(WIRELESS_RAW_HID_EPSIZE, 0, &s_out_xfer);
    if (err != ESP_OK || !s_out_xfer) {
        usb_host_transfer_free(s_in_xfer);
        s_in_xfer = NULL;
        usb_host_interface_release(s_client_hdl, dev_hdl, iface);
        usb_host_device_close(s_client_hdl, dev_hdl);
        return;
    }

    s_dev_hdl = dev_hdl;
    s_iface_num = iface;
    s_ep_in = ep_in;
    s_ep_out = ep_out;
    s_ready = true;

    s_in_xfer->device_handle = s_dev_hdl;
    s_in_xfer->bEndpointAddress = s_ep_in;
    s_in_xfer->callback = in_xfer_cb;
    s_in_xfer->num_bytes = WIRELESS_RAW_HID_EPSIZE;

    s_out_xfer->device_handle = s_dev_hdl;
    s_out_xfer->bEndpointAddress = s_ep_out;
    s_out_xfer->callback = out_xfer_cb;
    s_out_xfer->num_bytes = WIRELESS_RAW_HID_EPSIZE;

    err = usb_host_transfer_submit(s_in_xfer);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Initial Raw HID IN submit failed: %s", esp_err_to_name(err));
        close_rawhid_device();
        return;
    }

    ESP_LOGI(TAG, "Raw HID claimed: addr=%u iface=%u IN=0x%02X OUT=0x%02X",
             dev_addr, iface, ep_in, ep_out);

    /* Probe Jukebox PING so Host LCD can read JUKEBOX_FW_LABEL ("vXX+#YY") without altering SERIAL_NUMBER */
    uint8_t probe[WIRELESS_RAW_HID_EPSIZE] = {0xAE, 0x56, 0x01, 0};
    s_probe_pending = true;
    (void)usb_rawhid_host_send(probe);
}

static void client_event_cb(const usb_host_client_event_msg_t *event_msg, void *arg)
{
    (void)arg;
    switch (event_msg->event) {
        case USB_HOST_CLIENT_EVENT_NEW_DEV:
            handle_new_dev(event_msg->new_dev.address);
            break;
        case USB_HOST_CLIENT_EVENT_DEV_GONE:
            if (event_msg->dev_gone.dev_hdl == s_dev_hdl) {
                ESP_LOGI(TAG, "Raw HID device disconnected");
                close_rawhid_device();
            }
            break;
        default:
            break;
    }
}

static void usb_rawhid_task(void *arg)
{
    (void)arg;
    while (1) {
        usb_host_client_handle_events(s_client_hdl, portMAX_DELAY);
    }
}

static void usb_rawhid_out_task(void *arg)
{
    (void)arg;
    uint8_t pkt[WIRELESS_RAW_HID_EPSIZE];

    while (1) {
        if (xQueueReceive(s_out_queue, pkt, portMAX_DELAY) != pdTRUE) {
            continue;
        }
        if (!s_ready || !s_out_xfer) {
            continue;
        }
        if (xSemaphoreTake(s_out_mutex, pdMS_TO_TICKS(100)) != pdTRUE) {
            continue;
        }
        if (s_ready && s_out_xfer) {
            /* Clear stale semaphore token if any */
            xSemaphoreTake(s_out_done, 0);
            memcpy(s_out_xfer->data_buffer, pkt, WIRELESS_RAW_HID_EPSIZE);
            s_out_xfer->num_bytes = WIRELESS_RAW_HID_EPSIZE;
            esp_err_t err = usb_host_transfer_submit(s_out_xfer);
            if (err == ESP_OK) {
                if (xSemaphoreTake(s_out_done, pdMS_TO_TICKS(100)) != pdTRUE) {
                    ESP_LOGW(TAG, "Raw HID OUT transfer timed out");
                }
            } else {
                ESP_LOGW(TAG, "Raw HID OUT submit failed: %s", esp_err_to_name(err));
            }
        }
        xSemaphoreGive(s_out_mutex);
    }
}

esp_err_t usb_rawhid_host_init(usb_rawhid_rx_cb_t rx_cb)
{
    s_rx_cb = rx_cb;
    s_out_mutex = xSemaphoreCreateMutex();
    s_out_done = xSemaphoreCreateBinary();
    s_out_queue = xQueueCreate(16, WIRELESS_RAW_HID_EPSIZE);
    if (!s_out_mutex || !s_out_done || !s_out_queue) {
        return ESP_ERR_NO_MEM;
    }

    const usb_host_client_config_t client_cfg = {
        .is_synchronous = false,
        .max_num_event_msg = 8,
        .async = {
            .client_event_callback = client_event_cb,
            .callback_arg = NULL,
        },
    };
    esp_err_t err = usb_host_client_register(&client_cfg, &s_client_hdl);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "usb_host_client_register failed: %s", esp_err_to_name(err));
        return err;
    }

    BaseType_t ok_in = xTaskCreatePinnedToCore(usb_rawhid_task, "usb_rawhid", 4096, NULL, 5, NULL, 0);
    BaseType_t ok_out = xTaskCreatePinnedToCore(usb_rawhid_out_task, "usb_rawhid_out", 3072, NULL, 6, NULL, 0);
    return (ok_in == pdPASS && ok_out == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}

esp_err_t usb_rawhid_host_send(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    if (!data || !s_out_queue) {
        return ESP_ERR_INVALID_STATE;
    }
    if (!s_ready) {
        return ESP_ERR_INVALID_STATE;
    }
    if (xQueueSend(s_out_queue, data, 0) != pdTRUE) {
        uint8_t dropped[WIRELESS_RAW_HID_EPSIZE];
        xQueueReceive(s_out_queue, dropped, 0);
        return (xQueueSend(s_out_queue, data, 0) == pdTRUE) ? ESP_OK : ESP_ERR_TIMEOUT;
    }
    return ESP_OK;
}

bool usb_rawhid_host_consume_probe(void)
{
    if (s_probe_pending) {
        s_probe_pending = false;
        return true;
    }
    return false;
}
