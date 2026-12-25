#include <stdio.h>
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_pm.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "nvs_flash.h"
#include "sdkconfig.h"

#if CONFIG_HOST_USE_BSP_USB_POWER
#include "bsp/esp32_s3_usb_otg.h"
#endif

#include "battery_monitor.h"
#include "hotkey_router.h"
#include "lcd_ui.h"
#include "mode_manager.h"
#include "serial_console.h"
#include "transport.h"
#include "usb_hid_host.h"
#include "usb_rawhid_host.h"
#include "wireless_hid_proto.h"

static const char *TAG = "host_main";

/* Manual GPIO definitions for ESP32-S3-USB-OTG power & USB mux */
#define GPIO_USB_SEL       18
#define GPIO_DEV_VBUS_EN   12
#define GPIO_BOOST_EN      13
#define GPIO_IDEV_LIMIT_EN 17

static int s_host_pwr_src = -1; /* -1=uninit, 0=USB_DEV, 1=BATTERY_BOOST */

static void set_usb_host_power_source(bool use_battery_boost)
{
    int target = use_battery_boost ? 1 : 0;
    if (s_host_pwr_src == target) {
        return;
    }
#if CONFIG_HOST_USE_BSP_USB_POWER
    bsp_usb_host_power_mode(
        use_battery_boost ? BSP_USB_HOST_POWER_MODE_BATTERY : BSP_USB_HOST_POWER_MODE_USB_DEV,
        true);
#else
    /* Break-before-make so USB_DEV VBUS and 3.7V->5V boost never contend */
    gpio_set_level(GPIO_DEV_VBUS_EN, 0);
    gpio_set_level(GPIO_BOOST_EN, 0);
    vTaskDelay(pdMS_TO_TICKS(10));
    if (use_battery_boost) {
        gpio_set_level(GPIO_BOOST_EN, 1);
    } else {
        gpio_set_level(GPIO_DEV_VBUS_EN, 1);
    }
#endif
    s_host_pwr_src = target;
    ESP_LOGI(TAG, "USB Host 5V rail -> %s",
             use_battery_boost ? "BATTERY (3.7V->5V boost)" : "USB_DEV");
}

static void init_board_usb_host_power(void)
{
#if CONFIG_HOST_USE_BSP_USB_POWER
    ESP_LOGI(TAG, "Configuring USB Host mux via esp32_s3_usb_otg BSP (auto power rail)");
    bsp_usb_mode_select_host();
    bsp_usb_host_power_mode(BSP_USB_HOST_POWER_MODE_OFF, true);
#else
    ESP_LOGI(TAG, "Configuring USB Host mux via manual GPIOs 18/12/13/17 (auto power rail)");
    const gpio_config_t out_cfg = {
        .pin_bit_mask = (1ULL << GPIO_USB_SEL) |
                        (1ULL << GPIO_DEV_VBUS_EN) |
                        (1ULL << GPIO_BOOST_EN) |
                        (1ULL << GPIO_IDEV_LIMIT_EN),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&out_cfg));

    gpio_set_level(GPIO_BOOST_EN, 0);      /* Both rails off until initial ADC sample picks source */
    gpio_set_level(GPIO_DEV_VBUS_EN, 0);
    gpio_set_level(GPIO_USB_SEL, 1);       /* Route USB data to Female HOST port */
    gpio_set_level(GPIO_IDEV_LIMIT_EN, 1); /* Enable 500mA current limit */
#endif
}

static void on_radio_conn_change(bool connected)
{
    lcd_ui_set_radio_connected(connected);
}

static void on_radio_led_update(uint8_t led_mask)
{
    (void)usb_hid_host_set_leds(led_mask);
}

static void on_radio_rssi_update(int8_t rssi_dbm)
{
    lcd_ui_set_rssi(rssi_dbm);
}

static void on_radio_raw_hid_rx(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    (void)usb_rawhid_host_send(data);
}

static adapter_mode_t s_active_mode = ADAPTER_MODE_ESPNOW;

static void on_usb_raw_hid_rx(const uint8_t data[WIRELESS_RAW_HID_EPSIZE])
{
    if (data[0] == 0xAE && data[1] == 0x56 && data[2] == 0x81) {
        if (data[15] >= 0x20 && data[15] <= 0x7E) {
            char lbl[17];
            size_t n = 0;
            while (n < 16 && data[15 + n] >= 0x20 && data[15 + n] <= 0x7E) {
                lbl[n] = (char)data[15 + n];
                n++;
            }
            lbl[n] = '\0';
            lcd_ui_set_kb_version(lbl);
        }
        if (usb_rawhid_host_consume_probe()) {
            return;
        }
    }
    if (s_active_mode == ADAPTER_MODE_ESPNOW) {
        (void)transport_espnow_send_raw_hid(data);
    }
}

static void on_usb_conn_change(bool connected, const char *serial_str)
{
    lcd_ui_set_usb_connected(connected, serial_str);
}

static bool s_low_bat_eco_latched = false;

static void on_power_update(bool usb_powered, uint8_t bat_pct, int bat_mv, int usb_mv)
{
    (void)usb_mv;
    bool want_bat_boost = (!usb_powered && bat_mv >= 2500);
    set_usb_host_power_source(want_bat_boost);
    lcd_ui_set_power(usb_powered, bat_pct, bat_mv);
    if (!usb_powered && bat_mv >= 2500 && bat_pct <= 15) {
        if (!s_low_bat_eco_latched) {
            s_low_bat_eco_latched = true;
            ESP_LOGW(TAG, "Low battery (%u%%, %dmV) -> triggering Auto-Eco", (unsigned)bat_pct, bat_mv);
            lcd_ui_set_idle_eco(true);
            (void)usb_hid_host_set_eco_led(true);
            if (s_active_mode == ADAPTER_MODE_ESPNOW) {
                (void)transport_espnow_send_cmd(WIRELESS_CMD_DONGLE_ECO_ON);
            }
        }
    } else if (usb_powered || bat_pct >= 20) {
        s_low_bat_eco_latched = false;
    }
}

void app_main(void)
{
    /* 1. Route USB data & 5V VBUS to the USB-A Female host port immediately */
    init_board_usb_host_power();

    /* 2. Initialize NVS (stores active mode & NimBLE bonds) */
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

#if CONFIG_PM_ENABLE
    const esp_pm_config_t pm_cfg = {
        .max_freq_mhz = 240,
        .min_freq_mhz = 80,
        .light_sleep_enable = false,
    };
    ESP_ERROR_CHECK_WITHOUT_ABORT(esp_pm_configure(&pm_cfg));
#endif

    /* 3. Load persisted operating mode (0 = 2.4GHz, 1..3 = BLE slots) */
    adapter_mode_t mode = mode_manager_load();
    s_active_mode = mode;

    /* 4. Initialize 1.3" ST7789 LCD status UI & onboard ADC1 battery/USB monitor */
    ESP_ERROR_CHECK_WITHOUT_ABORT(lcd_ui_init());
    ESP_ERROR_CHECK_WITHOUT_ABORT(battery_monitor_start(on_power_update));
    if (s_host_pwr_src < 0) {
        set_usb_host_power_source(false);
    }
    (void)usb_hid_host_set_eco_led(lcd_ui_is_eco());

    /* 5. Start physical MENU button monitor for reboot-to-switch */
    ESP_ERROR_CHECK(mode_manager_start_button_monitor(mode));

    /* 6. Initialize ONLY the selected radio stack (no Wi-Fi/BLE coexistence overhead) */
    const transport_callbacks_t cbs = {
        .on_conn_change = on_radio_conn_change,
        .on_led_update  = on_radio_led_update,
        .on_rssi_update = on_radio_rssi_update,
        .on_raw_hid_rx  = on_radio_raw_hid_rx,
    };
    char mac_str[18] = {0};
    router_send_fn_t send_kbd_fn = NULL;
    router_send_mouse_fn_t send_mouse_fn = NULL;
    router_send_consumer_fn_t send_consumer_fn = NULL;

    if (mode == ADAPTER_MODE_ESPNOW) {
        ESP_ERROR_CHECK(transport_espnow_init(&cbs, mac_str));
        send_kbd_fn = transport_espnow_send;
        send_mouse_fn = transport_espnow_send_mouse;
        send_consumer_fn = transport_espnow_send_consumer;
        (void)transport_espnow_send_cmd(
            lcd_ui_is_eco() ? WIRELESS_CMD_DONGLE_ECO_ON : WIRELESS_CMD_DONGLE_ECO_OFF);
    } else {
        ESP_ERROR_CHECK(transport_ble_init(mode, &cbs, mac_str));
        send_kbd_fn = transport_ble_send;
        send_mouse_fn = transport_ble_send_mouse;
        send_consumer_fn = transport_ble_send_consumer;
    }

    lcd_ui_set_mode(mode, mac_str);

    /* 7. Create report queue, start hotkey router, USB Host HID, Raw HID tunnel, and Web Serial CLI */
    QueueHandle_t report_queue = xQueueCreate(32, sizeof(hid_input_evt_t));
    ESP_ERROR_CHECK(report_queue ? ESP_OK : ESP_ERR_NO_MEM);

    ESP_ERROR_CHECK(hotkey_router_start(report_queue, mode, send_kbd_fn, send_mouse_fn, send_consumer_fn));
    ESP_ERROR_CHECK(usb_hid_host_init(report_queue, on_usb_conn_change));
    ESP_ERROR_CHECK_WITHOUT_ABORT(usb_rawhid_host_init(on_usb_raw_hid_rx));
    ESP_ERROR_CHECK_WITHOUT_ABORT(serial_console_start(mode, mac_str));

    ESP_LOGI(TAG, "Moonlander Wireless Host ready in %s mode (%s)",
             adapter_mode_name(mode), mac_str);
}
