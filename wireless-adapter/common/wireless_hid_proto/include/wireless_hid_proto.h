#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Shared 2.4GHz ESP-NOW protocol and mode definitions between:
 *  - Keyboard-side Host (ESP32-S3-USB-OTG)
 *  - PC-side Receiver Dongle (LILYGO T-Dongle-S3)
 */

#define WIRELESS_HID_MAGIC        0x5A4D  /* 'Z','M' (ZSA Moonlander) */
#define WIRELESS_HID_PROTO_VER    1
#define WIRELESS_RAW_HID_EPSIZE   32

/**
 * Dynamic indexed RGB565 animation header stored in the `gif_data` flash partition.
 * Total header size: 16 + 512 = 528 bytes, followed by `frames * width * height` uint8_t indices.
 */
#define WIRELESS_GIF_MAGIC        0x4649475AUL /* 'Z','G','I','F' little-endian */
#define WIRELESS_GIF_MAX_FRAMES   120

typedef struct __attribute__((packed)) {
    uint32_t magic;        /* WIRELESS_GIF_MAGIC */
    uint16_t width;        /* Frame width in pixels */
    uint16_t height;       /* Frame height in pixels */
    uint16_t frames;       /* Number of frames (1..WIRELESS_GIF_MAX_FRAMES) */
    uint16_t delay_ms;     /* Frame delay in milliseconds */
    uint32_t reserved;     /* Reserved (0) */
    uint16_t palette[256]; /* Big-endian RGB565 palette */
} wireless_gif_header_t;

_Static_assert(sizeof(wireless_gif_header_t) == 528, "wireless_gif_header_t must be 528 bytes");

/**
 * Operating modes persisted in NVS on the Host board.
 * Changing mode writes the new value to NVS and triggers esp_restart().
 */
typedef enum {
    ADAPTER_MODE_ESPNOW = 0,  /* 2.4GHz ultra-low-latency dongle link */
    ADAPTER_MODE_BLE_1  = 1,  /* Bluetooth HID Slot 1 */
    ADAPTER_MODE_BLE_2  = 2,  /* Bluetooth HID Slot 2 */
    ADAPTER_MODE_BLE_3  = 3,  /* Bluetooth HID Slot 3 */
    ADAPTER_MODE_MAX    = 4,
} adapter_mode_t;

static inline const char *adapter_mode_name(adapter_mode_t mode)
{
    switch (mode) {
        case ADAPTER_MODE_ESPNOW: return "2.4GHz";
        case ADAPTER_MODE_BLE_1:  return "BLE 1";
        case ADAPTER_MODE_BLE_2:  return "BLE 2";
        case ADAPTER_MODE_BLE_3:  return "BLE 3";
        default:                  return "UNKNOWN";
    }
}

/**
 * Standard 8-byte USB HID Boot Protocol Keyboard Input Report.
 */
typedef struct __attribute__((packed)) {
    uint8_t modifier;    /* Modifier bitmask (LCtrl..RGui) */
    uint8_t reserved;    /* OEM reserved byte (0x00) */
    uint8_t keycode[6];  /* Up to 6 simultaneous HID Usage IDs */
} hid_kbd_report_t;

_Static_assert(sizeof(hid_kbd_report_t) == 8, "hid_kbd_report_t must be 8 bytes");

/**
 * Standard 5-byte USB HID Mouse Input Report (buttons, X, Y, vertical wheel, horizontal pan).
 */
typedef struct __attribute__((packed)) {
    uint8_t buttons;     /* Bit 0: Left, 1: Right, 2: Middle, 3: Back, 4: Forward */
    int8_t  x;           /* Relative X movement */
    int8_t  y;           /* Relative Y movement */
    int8_t  wheel;       /* Vertical scroll wheel */
    int8_t  pan;         /* Horizontal scroll (AC Pan) */
} wireless_mouse_report_t;

_Static_assert(sizeof(wireless_mouse_report_t) == 5, "wireless_mouse_report_t must be 5 bytes");

/**
 * Unified local queue event for both Host and Dongle.
 */
typedef enum {
    HID_EVT_KBD      = 1,
    HID_EVT_MOUSE    = 2,
    HID_EVT_CONSUMER = 3,
} hid_evt_type_t;

typedef struct {
    hid_evt_type_t type;
    union {
        hid_kbd_report_t        kbd;
        wireless_mouse_report_t mouse;
        uint16_t                consumer;
    };
} hid_input_evt_t;

/**
 * ESP-NOW packet types.
 */
typedef enum {
    WIRELESS_PKT_KBD_REPORT      = 0x01,  /* Host -> Dongle: 8-byte keyboard report */
    WIRELESS_PKT_LED_REPORT      = 0x02,  /* Dongle -> Host: 1-byte LED bitmask (Num/Caps/Scroll) */
    WIRELESS_PKT_HEARTBEAT       = 0x03,  /* Bidirectional keepalive */
    WIRELESS_PKT_CMD             = 0x04,  /* Host -> Dongle: control command (e.g. LCD flip) */
    WIRELESS_PKT_MOUSE_REPORT    = 0x05,  /* Host -> Dongle: 5-byte mouse report */
    WIRELESS_PKT_CONSUMER_REPORT = 0x06,  /* Host -> Dongle: 2-byte Consumer Control usage ID */
    WIRELESS_PKT_RAW_HID         = 0x07,  /* Bidirectional: 32-byte Raw HID tunnel (wireless_raw_hid_packet_t) */
} wireless_pkt_type_t;

typedef enum {
    WIRELESS_CMD_DONGLE_FLIP_LCD = 0x01, /* Toggle Dongle LCD 180 degrees & persist in NVS */
} wireless_cmd_t;

/**
 * On-air ESP-NOW frame (16 bytes total, well under 250-byte ESP-NOW limit).
 */
typedef struct __attribute__((packed)) {
    uint16_t magic;      /* WIRELESS_HID_MAGIC */
    uint8_t  version;    /* WIRELESS_HID_PROTO_VER */
    uint8_t  type;       /* wireless_pkt_type_t */
    uint16_t seq;        /* Monotonic sequence number */
    uint8_t  reserved[2];
    union {
        hid_kbd_report_t        kbd;
        wireless_mouse_report_t mouse;
        uint16_t                consumer;
        uint8_t                 leds; /* Bit 0: Num, Bit 1: Caps, Bit 2: Scroll */
        uint8_t                 cmd;  /* wireless_cmd_t */
        uint8_t                 raw[8];
    } payload;
} wireless_hid_packet_t;

_Static_assert(sizeof(wireless_hid_packet_t) == 16, "wireless_hid_packet_t must be 16 bytes");

/**
 * On-air ESP-NOW Raw HID tunnel frame (40 bytes total).
 */
typedef struct __attribute__((packed)) {
    uint16_t magic;       /* WIRELESS_HID_MAGIC */
    uint8_t  version;     /* WIRELESS_HID_PROTO_VER */
    uint8_t  type;        /* WIRELESS_PKT_RAW_HID */
    uint16_t seq;         /* Monotonic sequence number */
    uint8_t  reserved[2];
    uint8_t  data[WIRELESS_RAW_HID_EPSIZE];
} wireless_raw_hid_packet_t;

_Static_assert(sizeof(wireless_raw_hid_packet_t) == 40, "wireless_raw_hid_packet_t must be 40 bytes");

/**
 * Parse a "AA:BB:CC:DD:EE:FF" MAC string into a 6-byte array.
 * Returns true on success.
 */
static inline bool wireless_parse_mac_str(const char *str, uint8_t out_mac[6])
{
    if (!str || !out_mac) {
        return false;
    }
    unsigned int b[6] = {0};
    if (sscanf(str, "%02x:%02x:%02x:%02x:%02x:%02x",
               &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) != 6) {
        return false;
    }
    for (int i = 0; i < 6; i++) {
        out_mac[i] = (uint8_t)b[i];
    }
    return true;
}

static inline bool wireless_mac_is_zero(const uint8_t mac[6])
{
    return (mac[0] | mac[1] | mac[2] | mac[3] | mac[4] | mac[5]) == 0;
}

#ifdef __cplusplus
}
#endif
