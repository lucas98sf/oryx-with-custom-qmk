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
static QueueHandle_t s_rawhid_in_queue = NULL;
static volatile uint8_t s_led_mask = 0;
static volatile int64_t s_last_rx_us = 0;
static volatile bool s_pending_lcd_flip = false;
static volatile bool s_pending_bios_toggle = false;
static volatile bool s_host_eco = false;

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
    if (!s_rawhid_in_queue || !data) {
        return;
    }
    if (xQueueSend(s_rawhid_in_queue, data, 0) != pdTRUE) {
        uint8_t dropped[WIRELESS_RAW_HID_EPSIZE];
        xQueueReceive(s_rawhid_in_queue, dropped, 0);
        xQueueSend(s_rawhid_in_queue, data, 0);
    }
}

static void rawhid_forward_task(void *arg)
{
    (void)arg;
    uint8_t pkt[WIRELESS_RAW_HID_EPSIZE];

    while (1) {
        if (xQueueReceive(s_rawhid_in_queue, pkt, portMAX_DELAY) == pdTRUE) {
            esp_err_t err = ESP_ERR_TIMEOUT;
            for (int attempt = 0; attempt < 50; attempt++) {
                err = usb_hid_device_send_raw_hid(pkt);
                if (err != ESP_ERR_TIMEOUT) {
                    break;
                }
                vTaskDelay(pdMS_TO_TICKS(1));
            }
            if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
                ESP_LOGW(TAG, "usb_hid_device_send_raw_hid failed: %s", esp_err_to_name(err));
            }
        }
    }
}

static void on_espnow_cmd(wireless_cmd_t cmd)
{
    if (cmd == WIRELESS_CMD_DONGLE_FLIP_LCD) {
        s_pending_lcd_flip = true;
    } else if (cmd == WIRELESS_CMD_DONGLE_TOGGLE_BIOS) {
        s_pending_bios_toggle = true;
    } else if (cmd == WIRELESS_CMD_DONGLE_ECO_ON) {
        s_host_eco = true;
    } else if (cmd == WIRELESS_CMD_DONGLE_ECO_OFF) {
        s_host_eco = false;
    }
}

#define DONGLE_STUCK_KEY_TIMEOUT_US 1300000LL

static bool kbd_report_is_held(const hid_kbd_report_t *r)
{
    if (r->modifier != 0) return true;
    for (int i = 0; i < 6; i++) {
        if (r->keycode[i] != 0) return true;
    }
    return false;
}

static void hid_forward_task(void *arg)
{
    (void)arg;
    hid_input_evt_t evt;
    bool kbd_held = false;
    bool mouse_btn_held = false;
    bool consumer_held = false;

    while (1) {
        TickType_t wait_ticks = (kbd_held || mouse_btn_held || consumer_held)
                                    ? pdMS_TO_TICKS(150)
                                    : portMAX_DELAY;
        if (xQueueReceive(s_report_queue, &evt, wait_ticks) == pdTRUE) {
            s_last_rx_us = esp_timer_get_time();
            for (int attempt = 0; attempt < 10; attempt++) {
                esp_err_t err = ESP_OK;
                if (evt.type == HID_EVT_MOUSE) {
                    err = usb_hid_device_send_mouse(&evt.mouse);
                } else if (evt.type == HID_EVT_CONSUMER) {
                    err = usb_hid_device_send_consumer(evt.consumer);
                } else {
                    err = usb_hid_device_send_kbd(&evt.kbd);
                }
                if (err != ESP_ERR_TIMEOUT) {
                    break;
                }
                vTaskDelay(pdMS_TO_TICKS(1));
            }
            if (evt.type == HID_EVT_MOUSE) {
                mouse_btn_held = (evt.mouse.buttons != 0);
            } else if (evt.type == HID_EVT_CONSUMER) {
                consumer_held = (evt.consumer != 0);
            } else {
                kbd_held = kbd_report_is_held(&evt.kbd);
            }
        } else {
            int64_t last_pkt = espnow_rx_get_last_rx_us();
            int64_t now_us = esp_timer_get_time();
            if (last_pkt > 0 && (now_us - last_pkt) >= DONGLE_STUCK_KEY_TIMEOUT_US) {
                ESP_LOGW(TAG, "Host link timeout (%lldms) — releasing held inputs",
                         (long long)((now_us - last_pkt) / 1000));
                if (kbd_held) {
                    hid_kbd_report_t zero_kbd = {0};
                    for (int attempt = 0; attempt < 10; attempt++) {
                        if (usb_hid_device_send_kbd(&zero_kbd) != ESP_ERR_TIMEOUT) break;
                        vTaskDelay(pdMS_TO_TICKS(1));
                    }
                    kbd_held = false;
                }
                if (mouse_btn_held) {
                    wireless_mouse_report_t zero_mouse = {0};
                    for (int attempt = 0; attempt < 10; attempt++) {
                        if (usb_hid_device_send_mouse(&zero_mouse) != ESP_ERR_TIMEOUT) break;
                        vTaskDelay(pdMS_TO_TICKS(1));
                    }
                    mouse_btn_held = false;
                }
                if (consumer_held) {
                    for (int attempt = 0; attempt < 10; attempt++) {
                        if (usb_hid_device_send_consumer(0) != ESP_ERR_TIMEOUT) break;
                        vTaskDelay(pdMS_TO_TICKS(1));
                    }
                    consumer_held = false;
                }
            }
        }
    }
}

static void status_ui_task(void *arg)
{
    (void)arg;
    uint32_t hb_ticks = 0;
    uint32_t unmounted_ticks = 0;
    while (1) {
        bool usb_ok = usb_hid_device_is_mounted();
        bool usb_susp = usb_hid_device_is_suspended();
        if (!usb_ok) {
            if (unmounted_ticks < 100) unmounted_ticks++;
        } else {
            unmounted_ticks = 0;
        }
        /* PC is off or sleeping: USB suspended, or unmounted for >= 3s (standby 5V only) */
        bool pc_off = usb_susp || (!usb_ok && unmounted_ticks >= 15);
        bool sleep_outputs = pc_off || s_host_eco;

        int64_t espnow_rx_us = espnow_rx_get_last_rx_us();
        int64_t latest_rx = (espnow_rx_us > s_last_rx_us) ? espnow_rx_us : s_last_rx_us;
        int64_t age_ms = (esp_timer_get_time() - latest_rx) / 1000;
        bool link_active = (latest_rx > 0) && (age_ms < 5000);
        uint8_t leds = s_led_mask;
        bool caps_on = (leds & 0x02) != 0;

        /* Send periodic keepalive heartbeat while PC is awake so Host HUD displays live RSSI */
        if (++hb_ticks >= 15) { /* 15 * 200ms = 3s */
            hb_ticks = 0;
            if (!pc_off) {
                (void)espnow_rx_send_heartbeat();
            }
        }

        /* Sleep/wake ST7735 LCD + APA102 RGB LED together */
        status_lcd_set_sleep(sleep_outputs);

        if (sleep_outputs) {
            status_led_set_rgb(0, 0, 0, 0);       /* Off: PC off/suspended or Host Eco */
        } else if (!usb_ok) {
            status_led_set_rgb(40, 0, 0, 4);      /* Red: USB enumerating / not mounted */
        } else if (caps_on) {
            status_led_set_rgb(48, 28, 0, 6);     /* Amber: Caps Lock ON */
        } else if (link_active) {
            status_led_set_rgb(0, 48, 12, 6);     /* Green: Active 2.4GHz link */
        } else {
            status_led_set_rgb(0, 12, 40, 4);     /* Blue: Mounted, idle */
        }

        /* Handle any queued remote commands outside the Wi-Fi RX callback */
        if (s_pending_lcd_flip) {
            s_pending_lcd_flip = false;
            status_lcd_flip_180();
        }
        if (s_pending_bios_toggle) {
            s_pending_bios_toggle = false;
            bool next_bios = !usb_hid_device_is_bios_mode();
            (void)usb_hid_device_set_bios_mode(next_bios);
            vTaskDelay(pdMS_TO_TICKS(150));
            esp_restart();
        }

        /* Update 0.96" ST7735 LCD (only redraws on change & when awake) */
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

    /* 2. Create report & Raw HID queues and start TinyUSB Composite device */
    s_report_queue = xQueueCreate(48, sizeof(hid_input_evt_t));
    s_rawhid_in_queue = xQueueCreate(16, WIRELESS_RAW_HID_EPSIZE);
    ESP_ERROR_CHECK((s_report_queue && s_rawhid_in_queue) ? ESP_OK : ESP_ERR_NO_MEM);
    ESP_ERROR_CHECK(usb_hid_device_init(on_pc_led_update, on_usb_raw_hid_rx));

    /* 3. Start Wi-Fi STA + ESP-NOW receiver */
    char dongle_mac[18] = {0};
    ESP_ERROR_CHECK(espnow_rx_init(s_report_queue, on_espnow_cmd, on_espnow_raw_hid_rx, dongle_mac));

    /* 4. Initialize onboard APA102 LED, ST7735 LCD, and Web Serial CDC CLI */
    ESP_ERROR_CHECK_WITHOUT_ABORT(status_led_init());
    ESP_ERROR_CHECK_WITHOUT_ABORT(status_lcd_init(dongle_mac));
    ESP_ERROR_CHECK_WITHOUT_ABORT(serial_console_start(dongle_mac));

    /* 5. Start high-priority USB HID forwarder, Raw HID forwarder, and low-priority status UI task */
    xTaskCreatePinnedToCore(hid_forward_task, "hid_fwd", 3072, NULL, 8, NULL, 1);
    xTaskCreatePinnedToCore(rawhid_forward_task, "rawhid_fwd", 3072, NULL, 6, NULL, 1);
    xTaskCreatePinnedToCore(status_ui_task, "status_ui", 3072, NULL, 2, NULL, 0);

    ESP_LOGI(TAG, "Moonlander 2.4GHz Dongle ready (MAC: %s)", dongle_mac);
}
