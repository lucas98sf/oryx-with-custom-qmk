#include <stdbool.h>
#include <stdint.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "nvs_flash.h"

#include "espnow_rx.h"
#include "serial_console.h"
#include "status_lcd.h"
#include "status_led.h"
#include "usb_hid_device.h"
#include "wireless_hid_proto.h"

static const char *TAG = "dongle_main";

static QueueHandle_t s_report_queue = NULL;
static volatile uint8_t s_led_mask = 0;
static volatile int64_t s_last_rx_us = 0;
static volatile bool s_pending_lcd_flip = false;

static void on_pc_led_update(uint8_t led_mask)
{
    s_led_mask = led_mask;
    (void)espnow_rx_send_leds(led_mask);
}

static void on_usb_raw_hid_rx(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    (void)espnow_rx_send_raw_hid(data);
}

static void on_espnow_raw_hid_rx(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    (void)usb_hid_device_send_raw_hid(data);
}

static void on_espnow_cmd(wireless_cmd_t cmd)
{
    if (cmd == WIRELESS_CMD_DONGLE_FLIP_LCD) {
        s_pending_lcd_flip = true;
    }
}

static void hid_forward_task(void *arg)
{
    (void)arg;
    hid_input_evt_t evt;

    while (1) {
        if (xQueueReceive(s_report_queue, &evt, portMAX_DELAY) == pdTRUE) {
            s_last_rx_us = esp_timer_get_time();
            esp_err_t err = ESP_OK;
            if (evt.type == HID_EVT_MOUSE) {
                err = usb_hid_device_send_mouse(&evt.mouse);
            } else if (evt.type == HID_EVT_CONSUMER) {
                err = usb_hid_device_send_consumer(evt.consumer);
            } else {
                err = usb_hid_device_send_kbd(&evt.kbd);
            }
            if (err == ESP_ERR_TIMEOUT) {
                vTaskDelay(pdMS_TO_TICKS(1));
                if (evt.type == HID_EVT_MOUSE) {
                    (void)usb_hid_device_send_mouse(&evt.mouse);
                } else if (evt.type == HID_EVT_CONSUMER) {
                    (void)usb_hid_device_send_consumer(evt.consumer);
                } else {
                    (void)usb_hid_device_send_kbd(&evt.kbd);
                }
            }
        }
    }
}

static void status_ui_task(void *arg)
{
    (void)arg;
    uint32_t hb_ticks = 0;
    while (1) {
        bool usb_ok = usb_hid_device_is_mounted();
        int64_t age_ms = (esp_timer_get_time() - s_last_rx_us) / 1000;
        bool link_active = (s_last_rx_us > 0) && (age_ms < 5000);
        uint8_t leds = s_led_mask;
        bool caps_on = (leds & 0x02) != 0;

        /* Send periodic keepalive heartbeat so Host HUD displays live RSSI */
        if (++hb_ticks >= 15) { /* 15 * 200ms = 3s */
            hb_ticks = 0;
            (void)espnow_rx_send_heartbeat();
        }

        /* Update APA102 RGB LED */
        if (!usb_ok) {
            status_led_set_rgb(40, 0, 0, 4);      /* Red: USB not mounted */
        } else if (caps_on) {
            status_led_set_rgb(48, 28, 0, 6);     /* Amber: Caps Lock ON */
        } else if (link_active) {
            status_led_set_rgb(0, 48, 12, 6);     /* Green: Active 2.4GHz link */
        } else {
            status_led_set_rgb(0, 12, 40, 4);     /* Blue: Mounted, idle */
        }

        /* Handle any queued remote LCD flip command outside the Wi-Fi RX callback */
        if (s_pending_lcd_flip) {
            s_pending_lcd_flip = false;
            status_lcd_flip_180();
        }

        /* Update 0.96" ST7735 LCD (only redraws on change) */
        status_lcd_update(usb_ok, link_active, leds);

        vTaskDelay(pdMS_TO_TICKS(200));
    }
}

void app_main(void)
{
    /* 1. Initialize NVS (required by Wi-Fi PHY calibration) */
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    /* 2. Create report queue and start TinyUSB Composite Kbd + Mouse/Consumer + RawHID + CDC device */
    s_report_queue = xQueueCreate(48, sizeof(hid_input_evt_t));
    ESP_ERROR_CHECK(s_report_queue ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(usb_hid_device_init(on_pc_led_update, on_usb_raw_hid_rx));

    /* 3. Start Wi-Fi STA + ESP-NOW receiver */
    char dongle_mac[18] = {0};
    ESP_ERROR_CHECK(espnow_rx_init(s_report_queue, on_espnow_cmd, on_espnow_raw_hid_rx, dongle_mac));

    /* 4. Initialize onboard APA102 LED, ST7735 LCD, and Web Serial CDC CLI */
    ESP_ERROR_CHECK_WITHOUT_ABORT(status_led_init());
    ESP_ERROR_CHECK_WITHOUT_ABORT(status_lcd_init(dongle_mac));
    ESP_ERROR_CHECK_WITHOUT_ABORT(serial_console_start(dongle_mac));

    /* 5. Start high-priority USB HID forwarder and low-priority status UI task */
    xTaskCreatePinnedToCore(hid_forward_task, "hid_fwd", 3072, NULL, 8, NULL, 1);
    xTaskCreatePinnedToCore(status_ui_task, "status_ui", 3072, NULL, 2, NULL, 0);

    ESP_LOGI(TAG, "Moonlander 2.4GHz Dongle ready (MAC: %s)", dongle_mac);
}
