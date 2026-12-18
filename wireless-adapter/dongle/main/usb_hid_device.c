#include "usb_hid_device.h"

#include "class/hid/hid_device.h"
#include "esp_log.h"
#include "tinyusb.h"

static const char *TAG = "usb_hid_dev";

#define TUSB_DESC_TOTAL_LEN (TUD_CONFIG_DESC_LEN + CFG_TUD_HID * TUD_HID_DESC_LEN)

static usb_dev_led_cb_t s_led_cb = NULL;

/* Boot-protocol compatible keyboard HID report descriptor (no Report ID -> BIOS compatible) */
static const uint8_t s_hid_report_descriptor[] = {
    TUD_HID_REPORT_DESC_KEYBOARD()
};

static const char *s_hid_string_descriptor[] = {
    (const char[]){0x09, 0x04},          /* 0: English (0x0409) */
    "ZSA Moonlander Wireless",           /* 1: Manufacturer */
    "Moonlander 2.4GHz Receiver",        /* 2: Product */
    "ML-DONGLE-01",                      /* 3: Serial */
    "HID Boot Keyboard",                 /* 4: HID Interface */
};

static const uint8_t s_hid_configuration_descriptor[] = {
    /* Config number, interface count, string index, total length, attribute (remote wakeup), max power (mA) */
    TUD_CONFIG_DESCRIPTOR(1, 1, 0, TUSB_DESC_TOTAL_LEN, TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP, 100),
    /* Interface 0, string idx 4, Boot Keyboard protocol, report desc len, EP IN 0x81, EP size 16, polling 1ms */
    TUD_HID_DESCRIPTOR(0, 4, HID_ITF_PROTOCOL_KEYBOARD, sizeof(s_hid_report_descriptor), 0x81, 16, 1),
};

/* ---------------- TinyUSB HID Callbacks ---------------- */

uint8_t const *tud_hid_descriptor_report_cb(uint8_t instance)
{
    (void)instance;
    return s_hid_report_descriptor;
}

uint16_t tud_hid_get_report_cb(uint8_t instance, uint8_t report_id,
                               hid_report_type_t report_type, uint8_t *buffer, uint16_t reqlen)
{
    (void)instance;
    (void)report_id;
    (void)report_type;
    (void)buffer;
    (void)reqlen;
    return 0;
}

void tud_hid_set_report_cb(uint8_t instance, uint8_t report_id,
                           hid_report_type_t report_type, uint8_t const *buffer, uint16_t bufsize)
{
    (void)instance;
    (void)report_id;

    if (report_type == HID_REPORT_TYPE_OUTPUT && buffer && bufsize >= 1) {
        if (s_led_cb) {
            s_led_cb(buffer[0]);
        }
    }
}

/* ---------------- Public API ---------------- */

esp_err_t usb_hid_device_init(usb_dev_led_cb_t led_cb)
{
    s_led_cb = led_cb;

    const tinyusb_config_t tusb_cfg = {
        .device_descriptor = NULL,
        .string_descriptor = s_hid_string_descriptor,
        .string_descriptor_count = sizeof(s_hid_string_descriptor) / sizeof(s_hid_string_descriptor[0]),
        .external_phy = false,
        .configuration_descriptor = s_hid_configuration_descriptor,
    };

    esp_err_t err = tinyusb_driver_install(&tusb_cfg);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "TinyUSB Boot Keyboard HID initialized (1ms polling)");
    }
    return err;
}

esp_err_t usb_hid_device_send_kbd(const hid_kbd_report_t *report)
{
    if (!report) {
        return ESP_ERR_INVALID_ARG;
    }
    if (!tud_mounted()) {
        return ESP_ERR_INVALID_STATE;
    }

    /* Wake PC from suspend if remote wakeup is enabled */
    if (tud_suspended()) {
        tud_remote_wakeup();
    }

    if (!tud_hid_ready()) {
        return ESP_ERR_TIMEOUT;
    }

    bool ok = tud_hid_keyboard_report(0, report->modifier, report->keycode);
    return ok ? ESP_OK : ESP_FAIL;
}

bool usb_hid_device_is_mounted(void)
{
    return tud_mounted();
}
