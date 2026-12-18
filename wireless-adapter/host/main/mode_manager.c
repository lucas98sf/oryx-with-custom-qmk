#include "mode_manager.h"

#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "sdkconfig.h"

static const char *TAG = "mode_mgr";

#define NVS_NAMESPACE "adapter"
#define NVS_KEY_MODE  "mode"

static adapter_mode_t s_current_mode = ADAPTER_MODE_ESPNOW;

adapter_mode_t mode_manager_load(void)
{
    nvs_handle_t handle;
    uint8_t val = (uint8_t)ADAPTER_MODE_ESPNOW;

    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READONLY, &handle);
    if (err == ESP_OK) {
        if (nvs_get_u8(handle, NVS_KEY_MODE, &val) != ESP_OK || val >= ADAPTER_MODE_MAX) {
            val = (uint8_t)ADAPTER_MODE_ESPNOW;
        }
        nvs_close(handle);
    }

    s_current_mode = (adapter_mode_t)val;
    ESP_LOGI(TAG, "Loaded operating mode: %d (%s)", s_current_mode, adapter_mode_name(s_current_mode));
    return s_current_mode;
}

void mode_manager_switch_and_reboot(adapter_mode_t new_mode)
{
    if (new_mode >= ADAPTER_MODE_MAX) {
        new_mode = ADAPTER_MODE_ESPNOW;
    }

    ESP_LOGI(TAG, "Switching mode: %s -> %s (rebooting)",
             adapter_mode_name(s_current_mode), adapter_mode_name(new_mode));

    nvs_handle_t handle;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        ESP_ERROR_CHECK_WITHOUT_ABORT(nvs_set_u8(handle, NVS_KEY_MODE, (uint8_t)new_mode));
        ESP_ERROR_CHECK_WITHOUT_ABORT(nvs_commit(handle));
        nvs_close(handle);
    } else {
        ESP_LOGE(TAG, "Failed to open NVS for write: %s", esp_err_to_name(err));
    }

    vTaskDelay(pdMS_TO_TICKS(150));
    esp_restart();
}

static void menu_button_task(void *arg)
{
    (void)arg;
    const gpio_num_t btn_gpio = (gpio_num_t)CONFIG_HOST_MENU_BUTTON_GPIO;

    gpio_config_t io_conf = {
        .pin_bit_mask = (1ULL << btn_gpio),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&io_conf);

    bool prev_pressed = false;
    uint32_t press_ticks = 0;

    while (1) {
        bool pressed = (gpio_get_level(btn_gpio) == 0);
        if (pressed) {
            if (!prev_pressed) {
                press_ticks = 1;
            } else {
                press_ticks++;
            }
        } else if (prev_pressed && press_ticks >= 2) {
            /* Debounced release (>= 40ms press): cycle to next mode */
            adapter_mode_t next = (adapter_mode_t)((s_current_mode + 1) % ADAPTER_MODE_MAX);
            mode_manager_switch_and_reboot(next);
        } else {
            press_ticks = 0;
        }

        prev_pressed = pressed;
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

esp_err_t mode_manager_start_button_monitor(adapter_mode_t current_mode)
{
    s_current_mode = current_mode;
    BaseType_t ok = xTaskCreate(menu_button_task, "menu_btn", 2048, NULL, 3, NULL);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}
