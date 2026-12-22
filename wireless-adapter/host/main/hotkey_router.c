#include "hotkey_router.h"

#include <stdbool.h>
#include <string.h>
#include "esp_log.h"
#include "freertos/task.h"
#include "lcd_ui.h"
#include "mode_manager.h"
#include "sdkconfig.h"
#include "transport.h"
#include "usb_hid_host.h"

static const char *TAG = "router";

/* Standard USB HID Keyboard Usage IDs */
#define HID_KEY_D           0x07
#define HID_KEY_E           0x08
#define HID_KEY_H           0x0B
#define HID_KEY_SCROLL_LOCK 0x47
#define HID_KEY_1           0x1E
#define HID_KEY_2           0x1F
#define HID_KEY_3           0x20
#define HID_KEY_0           0x27

typedef struct {
    QueueHandle_t          queue;
    adapter_mode_t         mode;
    router_send_fn_t       send_kbd_fn;
    router_send_mouse_fn_t send_mouse_fn;
} router_ctx_t;

static router_ctx_t s_ctx;

static bool report_contains_key(const hid_kbd_report_t *r, uint8_t usage)
{
    for (int i = 0; i < 6; i++) {
        if (r->keycode[i] == usage) {
            return true;
        }
    }
    return false;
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
#if CONFIG_HOST_ENABLE_HOTKEY_SWITCH
    bool prev_rot_host = false;
    bool prev_rot_dongle = false;
    bool prev_eco = false;
    bool suppress_h = false;
    bool suppress_d = false;
    bool suppress_e = false;
    hid_kbd_report_t last_sent = {0};
    bool has_last_sent = false;
#endif

    while (1) {
        if (xQueueReceive(s_ctx.queue, &evt, portMAX_DELAY) != pdTRUE) {
            continue;
        }

        if (evt.type == HID_EVT_MOUSE) {
            if (s_ctx.send_mouse_fn) {
                s_ctx.send_mouse_fn(&evt.mouse);
            }
            continue;
        }

        const hid_kbd_report_t *report = &evt.kbd;

        adapter_mode_t target_mode;
        if (detect_mode_hotkey(report, &target_mode)) {
            ESP_LOGI(TAG, "Hotkey detected -> mode %s", adapter_mode_name(target_mode));

            /* Send an all-zero release report before rebooting so no key sticks */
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

        bool rot_host = scrl && key_h;
        bool rot_dongle = scrl && key_d;
        bool eco_key = scrl && key_e;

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
            lcd_ui_toggle_eco();
            (void)usb_hid_host_set_eco_led(lcd_ui_is_eco());
        }

        prev_rot_host = rot_host;
        prev_rot_dongle = rot_dongle;
        prev_eco = eco_key;

        if (!key_h) suppress_h = false;
        if (!key_d) suppress_d = false;
        if (!key_e) suppress_e = false;

        /*
         * Always strip Scroll Lock (used as our dedicated adapter hotkey modifier)
         * so it never leaks to the OS and triggers Deskflow/Synergy cursor screen-lock.
         * Also suppress consumed H/D/E keys until physically released.
         */
        hid_kbd_report_t filtered = *report;
        report_remove_key(&filtered, HID_KEY_SCROLL_LOCK);
        if (suppress_h) report_remove_key(&filtered, HID_KEY_H);
        if (suppress_d) report_remove_key(&filtered, HID_KEY_D);
        if (suppress_e) report_remove_key(&filtered, HID_KEY_E);

        if (has_last_sent && memcmp(&filtered, &last_sent, sizeof(filtered)) == 0) {
            continue;
        }
        last_sent = filtered;
        has_last_sent = true;

        if (s_ctx.send_kbd_fn) {
            s_ctx.send_kbd_fn(&filtered);
        }
#else
        if (s_ctx.send_kbd_fn) {
            s_ctx.send_kbd_fn(report);
        }
#endif
    }
}

esp_err_t hotkey_router_start(QueueHandle_t report_queue,
                              adapter_mode_t current_mode,
                              router_send_fn_t send_kbd_fn,
                              router_send_mouse_fn_t send_mouse_fn)
{
    s_ctx.queue = report_queue;
    s_ctx.mode = current_mode;
    s_ctx.send_kbd_fn = send_kbd_fn;
    s_ctx.send_mouse_fn = send_mouse_fn;

    BaseType_t ok = xTaskCreatePinnedToCore(router_task, "hid_router", 4096, NULL, 7, NULL, 1);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}
