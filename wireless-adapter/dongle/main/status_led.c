#include "status_led.h"

#include "driver/gpio.h"
#include "esp_rom_sys.h"
#include "sdkconfig.h"

#define T_DONGLE_APA102_CLK  39
#define T_DONGLE_APA102_DATA 40

#if CONFIG_DONGLE_ENABLE_LED

static void apa102_write_byte(uint8_t byte)
{
    for (int i = 7; i >= 0; i--) {
        gpio_set_level(T_DONGLE_APA102_DATA, (byte >> i) & 0x01);
        gpio_set_level(T_DONGLE_APA102_CLK, 1);
        esp_rom_delay_us(1);
        gpio_set_level(T_DONGLE_APA102_CLK, 0);
        esp_rom_delay_us(1);
    }
}

esp_err_t status_led_init(void)
{
    const gpio_config_t io_cfg = {
        .pin_bit_mask = (1ULL << T_DONGLE_APA102_CLK) | (1ULL << T_DONGLE_APA102_DATA),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t err = gpio_config(&io_cfg);
    if (err != ESP_OK) {
        return err;
    }
    gpio_set_level(T_DONGLE_APA102_CLK, 0);
    gpio_set_level(T_DONGLE_APA102_DATA, 0);
    status_led_set_rgb(0, 0, 24, 4);
    return ESP_OK;
}

void status_led_set_rgb(uint8_t r, uint8_t g, uint8_t b, uint8_t brightness)
{
    if (brightness > 31) {
        brightness = 31;
    }

    /* APA102 Start Frame (32 zero bits) */
    for (int i = 0; i < 4; i++) {
        apa102_write_byte(0x00);
    }

    /* LED Frame: 0b111xxxxx brightness, then B, G, R */
    apa102_write_byte((uint8_t)(0xE0 | brightness));
    apa102_write_byte(b);
    apa102_write_byte(g);
    apa102_write_byte(r);

    /* End Frame */
    for (int i = 0; i < 4; i++) {
        apa102_write_byte(0xFF);
    }
}

#else

esp_err_t status_led_init(void) { return ESP_OK; }
void status_led_set_rgb(uint8_t r, uint8_t g, uint8_t b, uint8_t brightness)
{
    (void)r; (void)g; (void)b; (void)brightness;
}

#endif /* CONFIG_DONGLE_ENABLE_LED */
