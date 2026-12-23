#include "battery_monitor.h"

#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char *TAG = "bat_mon";

/* ESP32-S3-USB-OTG voltage dividers */
#define CH_USB_VBUS   ADC_CHANNEL_0 /* GPIO 1, VBUS / 3.7 */
#define CH_BATTERY    ADC_CHANNEL_1 /* GPIO 2, VBAT / 2.0 */
#define DIV_USB_VBUS  3.7f
#define DIV_BATTERY   2.0f
#define USB_PRESENT_MV 3500
#define SAMPLES       8

static battery_power_cb_t s_cb = NULL;
static adc_oneshot_unit_handle_t s_adc = NULL;
static adc_cali_handle_t s_cali = NULL;

static volatile bool s_usb_powered = true;
static volatile uint8_t s_bat_pct = 0;
static volatile int s_bat_mv = 0;
static volatile int s_usb_mv = 0;

static uint8_t lipo_mv_to_pct(int mv)
{
    if (mv <= 3300) return 0;
    if (mv >= 4150) return 100;
    if (mv < 3700) {
        return (uint8_t)(((mv - 3300) * 40) / (3700 - 3300));
    }
    if (mv < 3850) {
        return (uint8_t)(40 + ((mv - 3700) * 30) / (3850 - 3700));
    }
    return (uint8_t)(70 + ((mv - 3850) * 30) / (4150 - 3850));
}

static int read_channel_mv(adc_channel_t ch)
{
    if (!s_adc) return -1;
    int sum = 0;
    int ok = 0;
    for (int i = 0; i < SAMPLES; i++) {
        int raw = 0;
        if (adc_oneshot_read(s_adc, ch, &raw) == ESP_OK) {
            int mv = 0;
            if (s_cali && adc_cali_raw_to_voltage(s_cali, raw, &mv) == ESP_OK) {
                sum += mv;
            } else {
                /* Rough fallback for 12-bit DB_12 (~3100mV full scale) */
                sum += (raw * 3100) / 4095;
            }
            ok++;
        }
    }
    return (ok > 0) ? (sum / ok) : -1;
}

static void sample_once(void)
{
    int usb_adc_mv = read_channel_mv(CH_USB_VBUS);
    int bat_adc_mv = read_channel_mv(CH_BATTERY);
    int usb_mv = (usb_adc_mv >= 0) ? (int)(usb_adc_mv * DIV_USB_VBUS) : 0;
    int bat_mv = (bat_adc_mv >= 0) ? (int)(bat_adc_mv * DIV_BATTERY) : 0;
    bool usb_ok = (usb_mv >= USB_PRESENT_MV) || (bat_mv < 2500);
    uint8_t pct = (bat_mv >= 2500) ? lipo_mv_to_pct(bat_mv) : 0;

    s_usb_mv = usb_mv;
    s_bat_mv = bat_mv;
    s_usb_powered = usb_ok;
    s_bat_pct = pct;

    if (s_cb) {
        s_cb(usb_ok, pct, bat_mv, usb_mv);
    }
}

static void bat_mon_task(void *arg)
{
    (void)arg;
    while (1) {
        sample_once();
        vTaskDelay(pdMS_TO_TICKS(5000));
    }
}

esp_err_t battery_monitor_start(battery_power_cb_t cb)
{
    s_cb = cb;

    adc_oneshot_unit_init_cfg_t unit_cfg = {
        .unit_id = ADC_UNIT_1,
        .ulp_mode = ADC_ULP_MODE_DISABLE,
    };
    esp_err_t err = adc_oneshot_new_unit(&unit_cfg, &s_adc);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "adc_oneshot_new_unit failed: %s", esp_err_to_name(err));
        return err;
    }

    adc_oneshot_chan_cfg_t ch_cfg = {
        .bitwidth = ADC_BITWIDTH_DEFAULT,
        .atten = ADC_ATTEN_DB_12,
    };
    ESP_ERROR_CHECK_WITHOUT_ABORT(adc_oneshot_config_channel(s_adc, CH_USB_VBUS, &ch_cfg));
    ESP_ERROR_CHECK_WITHOUT_ABORT(adc_oneshot_config_channel(s_adc, CH_BATTERY, &ch_cfg));

#if ADC_CALI_SCHEME_CURVE_FITTING_SUPPORTED
    adc_cali_curve_fitting_config_t cali_cfg = {
        .unit_id = ADC_UNIT_1,
        .atten = ADC_ATTEN_DB_12,
        .bitwidth = ADC_BITWIDTH_DEFAULT,
    };
    if (adc_cali_create_scheme_curve_fitting(&cali_cfg, &s_cali) != ESP_OK) {
        s_cali = NULL;
    }
#endif

    sample_once();
    ESP_LOGI(TAG, "Power monitor started (USB=%dmV [%s], BAT=%dmV [%u%%])",
             s_usb_mv, s_usb_powered ? "ON" : "OFF", s_bat_mv, (unsigned)s_bat_pct);

    BaseType_t ok = xTaskCreatePinnedToCore(bat_mon_task, "bat_mon", 3072, NULL, 1, NULL, 1);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}

void battery_monitor_get(bool *usb_powered, uint8_t *bat_pct, int *bat_mv, int *usb_mv)
{
    if (usb_powered) *usb_powered = s_usb_powered;
    if (bat_pct) *bat_pct = s_bat_pct;
    if (bat_mv) *bat_mv = s_bat_mv;
    if (usb_mv) *usb_mv = s_usb_mv;
}
