#include "hotkey_router.h"

#include <stdbool.h>
#include <string.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/task.h"
#include "lcd_ui.h"
#include "mode_manager.h"
#include "nvs.h"
#include "sdkconfig.h"
#include "transport.h"
#include "usb_hid_host.h"

static const char *TAG = "router";

/* Standard USB HID Keyboard Usage IDs */
#define HID_KEY_B           0x05
#define HID_KEY_D           0x07
#define HID_KEY_E           0x08
#define HID_KEY_H           0x0B
#define HID_KEY_BACKSPACE   0x2A
#define HID_KEY_SCROLL_LOCK 0x47
#define HID_KEY_1           0x1E
#define HID_KEY_2           0x1F
#define HID_KEY_3           0x20
#define HID_KEY_0           0x27

#define HOST_HELD_HEARTBEAT_US   350000LL
#define HOST_BLE_IDLE_TIMEOUT_US 10000000LL
#define HOST_ECO_PS_DELAY_US     5000000LL

typedef struct {
    QueueHandle_t             queue;
    adapter_mode_t            mode;
    router_send_fn_t          send_kbd_fn;
    router_send_mouse_fn_t    send_mouse_fn;
    router_send_consumer_fn_t send_consumer_fn;
} router_ctx_t;

static router_ctx_t s_ctx;
static volatile uint32_t s_auto_eco_sec = CONFIG_HOST_AUTO_ECO_TIMEOUT_SEC;

static uint32_t load_auto_eco_nvs(void)
{
    nvs_handle_t h;
    uint32_t val = CONFIG_HOST_AUTO_ECO_TIMEOUT_SEC;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_u32(h, "auto_eco_s", &val);
        nvs_close(h);
    }
    return val;
}

static bool report_contains_key(const hid_kbd_report_t *r, uint8_t usage)
{
    for (int i = 0; i < 6; i++) {
        if (r->keycode[i] == usage) {
            return true;
        }
    }
    return false;
}

static bool report_is_empty(const hid_kbd_report_t *r)
{
    if (r->modifier != 0) return false;
    for (int i = 0; i < 6; i++) {
        if (r->keycode[i] != 0) return false;
    }
    return true;
}

#if CONFIG_HOST_ENABLE_HOTKEY_SWITCH
static void report_remove_key(hid_kbd_report_t *r, uint8_t usage)
{
    int dst = 0;
    for (int src = 0; src < 6; src++) {
        if (r->keycode[src] != usage) {
            r->keycode[dst++] = r->keycode[src];
        }
    }
    while (dst < 6) {
        r->keycode[dst++] = 0;
    }
}
#endif

static bool detect_mode_hotkey(const hid_kbd_report_t *r, adapter_mode_t *out_mode)
{
#if CONFIG_HOST_ENABLE_HOTKEY_SWITCH
    if (!report_contains_key(r, HID_KEY_SCROLL_LOCK)) {
        return false;
    }
    if (report_contains_key(r, HID_KEY_0)) {
        *out_mode = ADAPTER_MODE_ESPNOW;
        return true;
    }
    if (report_contains_key(r, HID_KEY_1)) {
        *out_mode = ADAPTER_MODE_BLE_1;
        return true;
    }
    if (report_contains_key(r, HID_KEY_2)) {
        *out_mode = ADAPTER_MODE_BLE_2;
        return true;
    }
    if (report_contains_key(r, HID_KEY_3)) {
        *out_mode = ADAPTER_MODE_BLE_3;
        return true;
    }
#else
    (void)r;
    (void)out_mode;
#endif
    return false;
}

static void router_task(void *arg)
{
    (void)arg;
    hid_input_evt_t evt;
    int64_t last_activity_us = esp_timer_get_time();
    int64_t last_tx_us = last_activity_us;
    bool auto_eco_active = false;
    bool ble_idle_active = false;
    bool kbd_held = false;
    bool mouse_btn_held = false;
    bool consumer_held = false;
#if CONFIG_HOST_ENABLE_HOTKEY_SWITCH
    bool prev_rot_host = false;
    bool prev_rot_dongle = false;
    bool prev_eco = false;
    bool prev_bios = false;
    bool prev_clear_bond = false;
    bool suppress_h = false;
    bool suppress_d = false;
    bool suppress_e = false;
    bool suppress_b = false;
    bool suppress_bs = false;
    hid_kbd_report_t last_sent = {0};
    bool has_last_sent = false;
#endif

    while (1) {
        bool any_held = kbd_held || mouse_btn_held || consumer_held;
        TickType_t wait_ticks = (any_held && s_ctx.mode == ADAPTER_MODE_ESPNOW)
                                    ? pdMS_TO_TICKS(100)
                                    : pdMS_TO_TICKS(1000);
        if (xQueueReceive(s_ctx.queue, &evt, wait_ticks) != pdTRUE) {
            int64_t now_us = esp_timer_get_time();
            int64_t idle_us = now_us - last_activity_us;
            if (any_held && s_ctx.mode == ADAPTER_MODE_ESPNOW &&
                (now_us - last_tx_us) >= HOST_HELD_HEARTBEAT_US) {
                (void)transport_espnow_send_heartbeat();
                last_tx_us = now_us;
            }
            uint32_t timeout_s = s_auto_eco_sec;
            if (timeout_s > 0 && !auto_eco_active && !lcd_ui_is_eco()) {
                if (idle_us >= (int64_t)timeout_s * 1000000LL) {
                    ESP_LOGI(TAG, "Auto-Eco triggered after %us idle", (unsigned)timeout_s);
                    auto_eco_active = true;
                    lcd_ui_set_idle_eco(true);
                    (void)usb_hid_host_set_eco_led(true);
                    if (s_ctx.mode == ADAPTER_MODE_ESPNOW) {
                        (void)transport_espnow_send_cmd(WIRELESS_CMD_DONGLE_ECO_ON);
                    }
                }
            }
            if (!any_held) {
                if (s_ctx.mode == ADAPTER_MODE_ESPNOW) {
                    if ((auto_eco_active || lcd_ui_is_eco()) && idle_us >= HOST_ECO_PS_DELAY_US) {
                        transport_espnow_set_idle_ps(true);
                    }
                } else {
                    if (!ble_idle_active && idle_us >= HOST_BLE_IDLE_TIMEOUT_US) {
                        transport_ble_set_idle(true);
                        ble_idle_active = true;
                    }
                }
            }
            continue;
        }

        bool is_activity = (evt.type == HID_EVT_MOUSE) ||
                           (evt.type == HID_EVT_CONSUMER && evt.consumer != 0) ||
                           (evt.type == HID_EVT_KBD && !report_is_empty(&evt.kbd));
        if (is_activity) {
            last_activity_us = esp_timer_get_time();
            if (auto_eco_active) {
                auto_eco_active = false;
                lcd_ui_set_idle_eco(false);
                (void)usb_hid_host_set_eco_led(lcd_ui_is_eco());
                if (s_ctx.mode == ADAPTER_MODE_ESPNOW) {
                    (void)transport_espnow_send_cmd(
                        lcd_ui_is_eco() ? WIRELESS_CMD_DONGLE_ECO_ON : WIRELESS_CMD_DONGLE_ECO_OFF);
                }
            }
            if (s_ctx.mode == ADAPTER_MODE_ESPNOW) {
                transport_espnow_set_idle_ps(false);
            } else {
                transport_ble_set_idle(false);
                ble_idle_active = false;
            }
        }

        if (evt.type == HID_EVT_MOUSE) {
            mouse_btn_held = (evt.mouse.buttons != 0);
            if (s_ctx.send_mouse_fn) {
                s_ctx.send_mouse_fn(&evt.mouse);
                last_tx_us = esp_timer_get_time();
            }
            continue;
        }

        if (evt.type == HID_EVT_CONSUMER) {
            consumer_held = (evt.consumer != 0);
            if (s_ctx.send_consumer_fn) {
                s_ctx.send_consumer_fn(evt.consumer);
                last_tx_us = esp_timer_get_time();
            }
            continue;
        }

        const hid_kbd_report_t *report = &evt.kbd;

        adapter_mode_t target_mode;
        if (detect_mode_hotkey(report, &target_mode)) {
            ESP_LOGI(TAG, "Hotkey detected -> mode %s", adapter_mode_name(target_mode));

            /* Send an all-zero release report before rebooting so no key sticks */
            kbd_held = false;
            if (s_ctx.send_kbd_fn) {
                hid_kbd_report_t empty = {0};
                s_ctx.send_kbd_fn(&empty);
            }
            lcd_ui_show_switching(target_mode);
            mode_manager_switch_and_reboot(target_mode);
            continue;
        }

#if CONFIG_HOST_ENABLE_HOTKEY_SWITCH
        bool scrl = report_contains_key(report, HID_KEY_SCROLL_LOCK);
        bool key_h = report_contains_key(report, HID_KEY_H);
        bool key_d = report_contains_key(report, HID_KEY_D);
        bool key_e = report_contains_key(report, HID_KEY_E);
        bool key_b = report_contains_key(report, HID_KEY_B);
        bool key_bs = report_contains_key(report, HID_KEY_BACKSPACE);

        bool rot_host = scrl && key_h;
        bool rot_dongle = scrl && key_d;
        bool eco_key = scrl && key_e;
        bool bios_key = scrl && key_b;
        bool clear_bond = scrl && key_bs;

        if (rot_host && !prev_rot_host) {
            ESP_LOGI(TAG, "Hotkey ScrollLock+H -> rotate Host LCD");
            suppress_h = true;
            lcd_ui_rotate_next();
        }
        if (rot_dongle && !prev_rot_dongle && s_ctx.mode == ADAPTER_MODE_ESPNOW) {
            ESP_LOGI(TAG, "Hotkey ScrollLock+D -> flip Dongle LCD");
            suppress_d = true;
            transport_espnow_send_cmd(WIRELESS_CMD_DONGLE_FLIP_LCD);
        }
        if (eco_key && !prev_eco) {
            ESP_LOGI(TAG, "Hotkey ScrollLock+E -> toggle Host + Moonlander Eco Mode");
            suppress_e = true;
            auto_eco_active = false;
            lcd_ui_toggle_eco();
            (void)usb_hid_host_set_eco_led(lcd_ui_is_eco());
            if (s_ctx.mode == ADAPTER_MODE_ESPNOW) {
                (void)transport_espnow_send_cmd(
                    lcd_ui_is_eco() ? WIRELESS_CMD_DONGLE_ECO_ON : WIRELESS_CMD_DONGLE_ECO_OFF);
                if (!lcd_ui_is_eco()) {
                    transport_espnow_set_idle_ps(false);
                }
            }
        }
        if (bios_key && !prev_bios && s_ctx.mode == ADAPTER_MODE_ESPNOW) {
            ESP_LOGI(TAG, "Hotkey ScrollLock+B -> toggle Dongle BIOS Boot mode");
            suppress_b = true;
            transport_espnow_send_cmd(WIRELESS_CMD_DONGLE_TOGGLE_BIOS);
            lcd_ui_show_banner("DONGLE BIOS", "TOGGLED", 600);
        }
        if (clear_bond && !prev_clear_bond && s_ctx.mode != ADAPTER_MODE_ESPNOW) {
            ESP_LOGI(TAG, "Hotkey ScrollLock+Backspace -> clear BLE bonds");
            suppress_bs = true;
            lcd_ui_show_banner("BLE BONDS", "CLEARED!", 800);
            (void)transport_ble_clear_bonds();
        }

        prev_rot_host = rot_host;
        prev_rot_dongle = rot_dongle;
        prev_eco = eco_key;
        prev_bios = bios_key;
        prev_clear_bond = clear_bond;

        if (!key_h) suppress_h = false;
        if (!key_d) suppress_d = false;
        if (!key_e) suppress_e = false;
        if (!key_b) suppress_b = false;
        if (!key_bs) suppress_bs = false;

        /*
         * Always strip Scroll Lock (used as our dedicated adapter hotkey modifier)
         * so it never leaks to the OS and triggers Deskflow/Synergy cursor screen-lock.
         * Also suppress consumed H/D/E/B/Backspace keys until physically released.
         */
        hid_kbd_report_t filtered = *report;
        report_remove_key(&filtered, HID_KEY_SCROLL_LOCK);
        if (suppress_h) report_remove_key(&filtered, HID_KEY_H);
        if (suppress_d) report_remove_key(&filtered, HID_KEY_D);
        if (suppress_e) report_remove_key(&filtered, HID_KEY_E);
        if (suppress_b) report_remove_key(&filtered, HID_KEY_B);
        if (suppress_bs) report_remove_key(&filtered, HID_KEY_BACKSPACE);

        if (has_last_sent && memcmp(&filtered, &last_sent, sizeof(filtered)) == 0) {
            continue;
        }
        last_sent = filtered;
        has_last_sent = true;

        kbd_held = !report_is_empty(&filtered);
        if (s_ctx.send_kbd_fn) {
            s_ctx.send_kbd_fn(&filtered);
            last_tx_us = esp_timer_get_time();
        }
#else
        kbd_held = !report_is_empty(report);
        if (s_ctx.send_kbd_fn) {
            s_ctx.send_kbd_fn(report);
            last_tx_us = esp_timer_get_time();
        }
#endif
    }
}

esp_err_t hotkey_router_start(QueueHandle_t report_queue,
                              adapter_mode_t current_mode,
                              router_send_fn_t send_kbd_fn,
                              router_send_mouse_fn_t send_mouse_fn,
                              router_send_consumer_fn_t send_consumer_fn)
{
    s_ctx.queue = report_queue;
    s_ctx.mode = current_mode;
    s_ctx.send_kbd_fn = send_kbd_fn;
    s_ctx.send_mouse_fn = send_mouse_fn;
    s_ctx.send_consumer_fn = send_consumer_fn;
    s_auto_eco_sec = load_auto_eco_nvs();
    ESP_LOGI(TAG, "Auto-Eco idle timeout: %us (0=disabled)", (unsigned)s_auto_eco_sec);

    BaseType_t ok = xTaskCreatePinnedToCore(router_task, "hid_router", 4096, NULL, 7, NULL, 1);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}

uint32_t hotkey_router_get_auto_eco_sec(void)
{
    return s_auto_eco_sec;
}

esp_err_t hotkey_router_set_auto_eco_sec(uint32_t timeout_sec)
{
    if (timeout_sec > 3600) {
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open("adapter", NVS_READWRITE, &h);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_set_u32(h, "auto_eco_s", timeout_sec);
    if (err == ESP_OK) {
        err = nvs_commit(h);
    }
    nvs_close(h);
    if (err == ESP_OK) {
        s_auto_eco_sec = timeout_sec;
        ESP_LOGI(TAG, "Updated Auto-Eco timeout -> %us", (unsigned)timeout_sec);
    }
    return err;
}
