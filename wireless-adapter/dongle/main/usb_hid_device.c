#include "usb_hid_device.h"

#include <string.h>
#include "class/hid/hid_device.h"
#include "esp_log.h"
#include "tinyusb.h"

static const char *TAG = "usb_hid_dev";

#define ITF_NUM_KBD         0
#define ITF_NUM_MOUSE_CONS  1
#define ITF_NUM_RAWHID      2
#define ITF_NUM_CDC         3
#define ITF_NUM_CDC_DATA    4
#define ITF_NUM_TOTAL       5

#define REPORT_ID_MOUSE     1
#define REPORT_ID_CONSUMER  2

#define EP_KBD_IN           0x81
#define EP_MOUSE_CONS_IN    0x82
#define EP_RAWHID_IN        0x83
#define EP_RAWHID_OUT       0x04
#define EP_CDC_NOTIF        0x84
#define EP_CDC_OUT          0x05
#define EP_CDC_IN           0x85

#define TUSB_DESC_TOTAL_LEN (TUD_CONFIG_DESC_LEN + TUD_HID_DESC_LEN + TUD_HID_DESC_LEN + TUD_HID_INOUT_DESC_LEN + TUD_CDC_DESC_LEN)

static usb_dev_led_cb_t s_led_cb = NULL;
static usb_dev_rawhid_cb_t s_rawhid_cb = NULL;

/* Interface 0: Boot-protocol compatible keyboard (no Report ID -> BIOS/UEFI compatible) */
static const uint8_t s_hid_kbd_report_desc[] = {
    TUD_HID_REPORT_DESC_KEYBOARD()
};

/* Interface 1: Composite Mouse (Report ID 1) + Consumer Control (Report ID 2) */
static const uint8_t s_hid_mouse_cons_report_desc[] = {
    TUD_HID_REPORT_DESC_MOUSE(HID_REPORT_ID(REPORT_ID_MOUSE)),
    TUD_HID_REPORT_DESC_CONSUMER(HID_REPORT_ID(REPORT_ID_CONSUMER)),
};

/* Interface 2: QMK-compatible 32-byte Raw HID (Usage Page 0xFF60, Usage 0x61) */
static const uint8_t s_hid_rawhid_report_desc[] = {
    0x06, 0x60, 0xFF, /* Usage Page (Vendor Defined 0xFF60) */
    0x09, 0x61,       /* Usage (0x61) */
    0xA1, 0x01,       /* Collection (Application) */
    0x09, 0x62,       /*   Usage (0x62) */
    0x15, 0x00,       /*   Logical Minimum (0) */
    0x26, 0xFF, 0x00, /*   Logical Maximum (255) */
    0x95, WIRELESS_RAW_HID_EPSIZE, /* Report Count (32) */
    0x75, 0x08,       /*   Report Size (8) */
    0x81, 0x02,       /*   Input (Data, Var, Abs) */
    0x09, 0x63,       /*   Usage (0x63) */
    0x15, 0x00,       /*   Logical Minimum (0) */
    0x26, 0xFF, 0x00, /*   Logical Maximum (255) */
    0x95, WIRELESS_RAW_HID_EPSIZE, /* Report Count (32) */
    0x75, 0x08,       /*   Report Size (8) */
    0x91, 0x02,       /*   Output (Data, Var, Abs) */
    0xC0              /* End Collection */
};

static const tusb_desc_device_t s_device_descriptor = {
    .bLength            = sizeof(tusb_desc_device_t),
    .bDescriptorType    = TUSB_DESC_DEVICE,
    .bcdUSB             = 0x0200,
    .bDeviceClass       = TUSB_CLASS_MISC,
    .bDeviceSubClass    = MISC_SUBCLASS_COMMON,
    .bDeviceProtocol    = MISC_PROTOCOL_IAD,
    .bMaxPacketSize0    = CFG_TUD_ENDPOINT0_SIZE,
    .idVendor           = 0x3297, /* ZSA Technology Labs */
    .idProduct          = 0x1969, /* Moonlander Mark I */
    .bcdDevice          = 0x0100,
    .iManufacturer      = 1,
    .iProduct           = 2,
    .iSerialNumber      = 3,
    .bNumConfigurations = 1,
};

static const char *s_hid_string_descriptor[] = {
    (const char[]){0x09, 0x04},          /* 0: English (0x0409) */
    "ZSA Technology Labs",               /* 1: Manufacturer */
    "Moonlander Mark I",                 /* 2: Product */
    "WAZaM/wireless",                    /* 3: Serial */
    "HID Boot Keyboard",                 /* 4: Keyboard Interface */
    "HID Mouse & Media",                 /* 5: Mouse + Consumer Interface */
    "Moonlander Raw HID",                /* 6: Raw HID Jukebox Tunnel */
    "Moonlander Control CDC",            /* 7: CDC Serial Console */
};

static const uint8_t s_hid_configuration_descriptor[] = {
    /* Config 1, 5 interfaces, string idx 0, total len, remote wakeup, 100mA */
    TUD_CONFIG_DESCRIPTOR(1, ITF_NUM_TOTAL, 0, TUSB_DESC_TOTAL_LEN, TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP, 100),
    /* Interface 0: Boot Keyboard, EP IN 0x81, 16B, 1ms polling */
    TUD_HID_DESCRIPTOR(ITF_NUM_KBD, 4, HID_ITF_PROTOCOL_KEYBOARD, sizeof(s_hid_kbd_report_desc), EP_KBD_IN, 16, 1),
    /* Interface 1: Mouse + Consumer Control, EP IN 0x82, 16B, 1ms polling */
    TUD_HID_DESCRIPTOR(ITF_NUM_MOUSE_CONS, 5, HID_ITF_PROTOCOL_NONE, sizeof(s_hid_mouse_cons_report_desc), EP_MOUSE_CONS_IN, 16, 1),
    /* Interface 2: 32-byte Raw HID IN/OUT (QMK Jukebox), EP IN 0x83 / OUT 0x04, 1ms polling */
    TUD_HID_INOUT_DESCRIPTOR(ITF_NUM_RAWHID, 6, HID_ITF_PROTOCOL_NONE, sizeof(s_hid_rawhid_report_desc),
                             EP_RAWHID_OUT, EP_RAWHID_IN, WIRELESS_RAW_HID_EPSIZE, 1),
    /* Interface 3-4: CDC ACM serial console for Web Serial pairing & ZGIF uploads */
    TUD_CDC_DESCRIPTOR(ITF_NUM_CDC, 7, EP_CDC_NOTIF, 8, EP_CDC_OUT, EP_CDC_IN, 64),
};

/* ---------------- TinyUSB HID Callbacks ---------------- */

uint8_t const *tud_hid_descriptor_report_cb(uint8_t instance)
{
    if (instance == ITF_NUM_MOUSE_CONS) {
        return s_hid_mouse_cons_report_desc;
    }
    if (instance == ITF_NUM_RAWHID) {
        return s_hid_rawhid_report_desc;
    }
    return s_hid_kbd_report_desc;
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
    (void)report_id;
    if (instance == ITF_NUM_KBD && report_type == HID_REPORT_TYPE_OUTPUT && buffer && bufsize >= 1) {
        if (s_led_cb) {
            s_led_cb(buffer[0]);
        }
    } else if (instance == ITF_NUM_RAWHID && buffer && bufsize > 0 && s_rawhid_cb) {
        uint8_t pkt[WIRELESS_RAW_HID_EPSIZE] = {0};
        size_t copy_len = (bufsize > WIRELESS_RAW_HID_EPSIZE) ? WIRELESS_RAW_HID_EPSIZE : bufsize;
        memcpy(pkt, buffer, copy_len);
        s_rawhid_cb(pkt);
    }
}

/* ---------------- Public API ---------------- */

esp_err_t usb_hid_device_init(usb_dev_led_cb_t led_cb, usb_dev_rawhid_cb_t rawhid_cb)
{
    s_led_cb = led_cb;
    s_rawhid_cb = rawhid_cb;

    const tinyusb_config_t tusb_cfg = {
        .device_descriptor = &s_device_descriptor,
        .string_descriptor = s_hid_string_descriptor,
        .string_descriptor_count = sizeof(s_hid_string_descriptor) / sizeof(s_hid_string_descriptor[0]),
        .external_phy = false,
        .configuration_descriptor = s_hid_configuration_descriptor,
    };

    esp_err_t err = tinyusb_driver_install(&tusb_cfg);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "TinyUSB Composite Kbd + Mouse/Consumer + RawHID + CDC initialized");
    }
    return err;
}

esp_err_t usb_hid_device_send_kbd(const hid_kbd_report_t *report)
{
    if (!report) return ESP_ERR_INVALID_ARG;
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (tud_suspended()) tud_remote_wakeup();
    if (!tud_hid_n_ready(ITF_NUM_KBD)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_keyboard_report(ITF_NUM_KBD, 0, report->modifier, report->keycode)
               ? ESP_OK
               : ESP_FAIL;
}

esp_err_t usb_hid_device_send_mouse(const wireless_mouse_report_t *report)
{
    if (!report) return ESP_ERR_INVALID_ARG;
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (tud_suspended()) tud_remote_wakeup();
    if (!tud_hid_n_ready(ITF_NUM_MOUSE_CONS)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_mouse_report(ITF_NUM_MOUSE_CONS, REPORT_ID_MOUSE,
                                  report->buttons, report->x, report->y,
                                  report->wheel, report->pan)
               ? ESP_OK
               : ESP_FAIL;
}

esp_err_t usb_hid_device_send_consumer(uint16_t usage)
{
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (tud_suspended()) tud_remote_wakeup();
    if (!tud_hid_n_ready(ITF_NUM_MOUSE_CONS)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_report(ITF_NUM_MOUSE_CONS, REPORT_ID_CONSUMER, &usage, sizeof(usage))
               ? ESP_OK
               : ESP_FAIL;
}

esp_err_t usb_hid_device_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    if (!data) return ESP_ERR_INVALID_ARG;
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (!tud_hid_n_ready(ITF_NUM_RAWHID)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_report(ITF_NUM_RAWHID, 0, data, WIRELESS_RAW_HID_EPSIZE)
               ? ESP_OK
               : ESP_FAIL;
}

bool usb_hid_device_is_mounted(void)
{
    return tud_mounted();
}
