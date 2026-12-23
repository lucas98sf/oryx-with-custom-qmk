#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <esp_err.h>
#include "wireless_hid_proto.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*usb_rawhid_rx_cb_t)(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

/**
 * Register a dedicated USB Host client to claim Moonlander's Raw HID interface
 * (class=0x03, sub=0x00, proto=0x00 with 32-byte Interrupt IN + OUT endpoints).
 * Must be called AFTER usb_host_install() (i.e. after usb_hid_host_init()).
 */
esp_err_t usb_rawhid_host_init(usb_rawhid_rx_cb_t rx_cb);

/**
 * Send a 32-byte Raw HID packet to the attached keyboard over its Interrupt OUT endpoint.
 */
esp_err_t usb_rawhid_host_send(const uint8_t data[WIRELESS_RAW_HID_EPSIZE]);

/**
 * Consume the pending boot-probe flag set when Host sends its initial Jukebox PING.
 * Returns true once if a probe reply was expected (so Host suppresses forwarding it over ESP-NOW).
 */
bool usb_rawhid_host_consume_probe(void);

#ifdef __cplusplus
}
#endif
