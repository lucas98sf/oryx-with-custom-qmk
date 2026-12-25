#include "usb_hid_device.h"

#include <string.h>
#include "class/hid/hid_device.h"
#include "esp_log.h"
#include "nvs.h"
#include "tinyusb.h"

static const char *TAG = "usb_hid_dev";

/* Normal mode (4 data IN EPs: 0x81..0x84): ITF 0 Composite HID, ITF 1 RawHID, ITF 2-3 CDC */
#define ITF_NORM_HID        0
#define ITF_NORM_RAWHID     1
#define ITF_NORM_CDC        2
#define ITF_NORM_TOTAL      4
#define NORM_ID_KBD         1
#define NORM_ID_MOUSE       2
#define NORM_ID_CONSUMER    3

/* BIOS Boot mode (3 data IN EPs: 0x81..0x83, no CDC): ITF 0 Boot Kbd, ITF 1 Mouse+Consumer, ITF 2 RawHID */
#define ITF_BIOS_KBD        0
#define ITF_BIOS_MOUSE_CONS 1
#define ITF_BIOS_RAWHID     2
#define ITF_BIOS_TOTAL      3
#define BIOS_ID_MOUSE       1
#define BIOS_ID_CONSUMER    2

#define TUSB_DESC_NORM_LEN (TUD_CONFIG_DESC_LEN + TUD_HID_DESC_LEN + TUD_HID_INOUT_DESC_LEN + TUD_CDC_DESC_LEN)
#define TUSB_DESC_BIOS_LEN (TUD_CONFIG_DESC_LEN + TUD_HID_DESC_LEN + TUD_HID_DESC_LEN + TUD_HID_INOUT_DESC_LEN)

static usb_dev_led_cb_t s_led_cb = NULL;
static usb_dev_rawhid_cb_t s_rawhid_cb = NULL;
static bool s_bios_mode = false;

/* Normal mode ITF 0: Composite Keyboard (ID 1) + Mouse (ID 2) + Consumer Control (ID 3) */
static const uint8_t s_hid_composite_report_desc[] = {
    TUD_HID_REPORT_DESC_KEYBOARD(HID_REPORT_ID(NORM_ID_KBD)),
    TUD_HID_REPORT_DESC_MOUSE(HID_REPORT_ID(NORM_ID_MOUSE)),
    TUD_HID_REPORT_DESC_CONSUMER(HID_REPORT_ID(NORM_ID_CONSUMER)),
};

/* BIOS mode ITF 0: Pure Boot-Protocol Keyboard (no Report ID -> UEFI/BIOS compatible) */
static const uint8_t s_hid_boot_kbd_report_desc[] = {
    TUD_HID_REPORT_DESC_KEYBOARD()
};

/* BIOS mode ITF 1: Mouse (ID 1) + Consumer Control (ID 2) */
static const uint8_t s_hid_mouse_cons_report_desc[] = {
    TUD_HID_REPORT_DESC_MOUSE(HID_REPORT_ID(BIOS_ID_MOUSE)),
    TUD_HID_REPORT_DESC_CONSUMER(HID_REPORT_ID(BIOS_ID_CONSUMER)),
};

/* Shared Raw HID descriptor: QMK-compatible 32-byte Raw HID (Usage Page 0xFF60, Usage 0x61) */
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
    "HID Keyboard Mouse Media",          /* 4: Composite HID / Boot Keyboard */
    "Moonlander Raw HID",                /* 5: Raw HID Jukebox / Keymapp Tunnel */
    "Moonlander Control CDC",            /* 6: CDC Serial Console */
};

static const uint8_t s_cfg_desc_normal[] = {
    TUD_CONFIG_DESCRIPTOR(1, ITF_NORM_TOTAL, 0, TUSB_DESC_NORM_LEN, TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP, 100),
    TUD_HID_DESCRIPTOR(ITF_NORM_HID, 4, HID_ITF_PROTOCOL_NONE, sizeof(s_hid_composite_report_desc), 0x81, 16, 1),
    TUD_HID_INOUT_DESCRIPTOR(ITF_NORM_RAWHID, 5, HID_ITF_PROTOCOL_NONE, sizeof(s_hid_rawhid_report_desc),
                             0x02, 0x82, WIRELESS_RAW_HID_EPSIZE, 1),
    TUD_CDC_DESCRIPTOR(ITF_NORM_CDC, 6, 0x83, 8, 0x04, 0x84, 64),
};

static const uint8_t s_cfg_desc_bios[] = {
    TUD_CONFIG_DESCRIPTOR(1, ITF_BIOS_TOTAL, 0, TUSB_DESC_BIOS_LEN, TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP, 100),
    TUD_HID_DESCRIPTOR(ITF_BIOS_KBD, 4, HID_ITF_PROTOCOL_KEYBOARD, sizeof(s_hid_boot_kbd_report_desc), 0x81, 16, 1),
    TUD_HID_DESCRIPTOR(ITF_BIOS_MOUSE_CONS, 4, HID_ITF_PROTOCOL_NONE, sizeof(s_hid_mouse_cons_report_desc), 0x82, 16, 1),
    TUD_HID_INOUT_DESCRIPTOR(ITF_BIOS_RAWHID, 5, HID_ITF_PROTOCOL_NONE, sizeof(s_hid_rawhid_report_desc),
                             0x03, 0x83, WIRELESS_RAW_HID_EPSIZE, 1),
};

/* ---------------- TinyUSB HID Callbacks ---------------- */

uint8_t const *tud_hid_descriptor_report_cb(uint8_t instance)
{
    if (s_bios_mode) {
        if (instance == ITF_BIOS_MOUSE_CONS) return s_hid_mouse_cons_report_desc;
        if (instance == ITF_BIOS_RAWHID)     return s_hid_rawhid_report_desc;
        return s_hid_boot_kbd_report_desc;
    }
    return (instance == ITF_NORM_RAWHID) ? s_hid_rawhid_report_desc : s_hid_composite_report_desc;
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
    uint8_t kbd_itf = s_bios_mode ? ITF_BIOS_KBD : ITF_NORM_HID;
    uint8_t raw_itf = s_bios_mode ? ITF_BIOS_RAWHID : ITF_NORM_RAWHID;
    if (instance == kbd_itf && report_type == HID_REPORT_TYPE_OUTPUT && buffer && bufsize >= 1) {
        if (s_led_cb) {
            s_led_cb(buffer[0]);
        }
    } else if (instance == raw_itf && buffer && bufsize > 0 && s_rawhid_cb) {
        uint8_t pkt[WIRELESS_RAW_HID_EPSIZE] = {0};
        size_t copy_len = (bufsize > WIRELESS_RAW_HID_EPSIZE) ? WIRELESS_RAW_HID_EPSIZE : bufsize;
        memcpy(pkt, buffer, copy_len);
        s_rawhid_cb(pkt);
    }
}

static bool load_bios_mode_nvs(void)
{
    nvs_handle_t h;
    uint8_t val = 0;
    if (nvs_open("adapter", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_u8(h, "bios_boot", &val);
        nvs_close(h);
    }
    return val != 0;
}

/* ---------------- Public API ---------------- */

esp_err_t usb_hid_device_init(usb_dev_led_cb_t led_cb, usb_dev_rawhid_cb_t rawhid_cb)
{
    s_led_cb = led_cb;
    s_rawhid_cb = rawhid_cb;
    s_bios_mode = load_bios_mode_nvs();

    const tinyusb_config_t tusb_cfg = {
        .device_descriptor = &s_device_descriptor,
        .string_descriptor = s_hid_string_descriptor,
        .string_descriptor_count = sizeof(s_hid_string_descriptor) / sizeof(s_hid_string_descriptor[0]),
        .external_phy = false,
        .configuration_descriptor = s_bios_mode ? s_cfg_desc_bios : s_cfg_desc_normal,
    };

    esp_err_t err = tinyusb_driver_install(&tusb_cfg);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "TinyUSB initialized in %s mode (%d data IN EPs)",
                 s_bios_mode ? "BIOS BOOT (no CDC)" : "NORMAL (Composite HID+RawHID+CDC)",
                 s_bios_mode ? 3 : 4);
    }
    return err;
}

esp_err_t usb_hid_device_send_kbd(const hid_kbd_report_t *report)
{
    if (!report) return ESP_ERR_INVALID_ARG;
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (tud_suspended()) tud_remote_wakeup();
    uint8_t itf = s_bios_mode ? ITF_BIOS_KBD : ITF_NORM_HID;
    uint8_t rid = s_bios_mode ? 0 : NORM_ID_KBD;
    if (!tud_hid_n_ready(itf)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_keyboard_report(itf, rid, report->modifier, report->keycode)
               ? ESP_OK
               : ESP_FAIL;
}

esp_err_t usb_hid_device_send_mouse(const wireless_mouse_report_t *report)
{
    if (!report) return ESP_ERR_INVALID_ARG;
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (tud_suspended()) tud_remote_wakeup();
    uint8_t itf = s_bios_mode ? ITF_BIOS_MOUSE_CONS : ITF_NORM_HID;
    uint8_t rid = s_bios_mode ? BIOS_ID_MOUSE : NORM_ID_MOUSE;
    if (!tud_hid_n_ready(itf)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_mouse_report(itf, rid,
                                  report->buttons, report->x, report->y,
                                  report->wheel, report->pan)
               ? ESP_OK
               : ESP_FAIL;
}

esp_err_t usb_hid_device_send_consumer(uint16_t usage)
{
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    if (tud_suspended()) tud_remote_wakeup();
    uint8_t itf = s_bios_mode ? ITF_BIOS_MOUSE_CONS : ITF_NORM_HID;
    uint8_t rid = s_bios_mode ? BIOS_ID_CONSUMER : NORM_ID_CONSUMER;
    if (!tud_hid_n_ready(itf)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_report(itf, rid, &usage, sizeof(usage))
               ? ESP_OK
               : ESP_FAIL;
}

esp_err_t usb_hid_device_send_raw_hid(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    if (!data) return ESP_ERR_INVALID_ARG;
    if (!tud_mounted()) return ESP_ERR_INVALID_STATE;
    uint8_t itf = s_bios_mode ? ITF_BIOS_RAWHID : ITF_NORM_RAWHID;
    if (!tud_hid_n_ready(itf)) return ESP_ERR_TIMEOUT;

    return tud_hid_n_report(itf, 0, data, WIRELESS_RAW_HID_EPSIZE)
               ? ESP_OK
               : ESP_FAIL;
}

bool usb_hid_device_is_mounted(void)
{
    return tud_mounted();
}

bool usb_hid_device_is_suspended(void)
{
    return tud_suspended();
}

bool usb_hid_device_is_bios_mode(void)
{
    return s_bios_mode;
}

esp_err_t usb_hid_device_set_bios_mode(bool bios_mode)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open("adapter", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "bios_boot", bios_mode ? 1 : 0);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "Persisted BIOS Boot mode -> %d (takes effect on reboot)", bios_mode ? 1 : 0);
    }
    return err;
}
