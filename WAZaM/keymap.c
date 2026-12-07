#include QMK_KEYBOARD_H
#include "version.h"
#include "raw_hid.h"
#define MOON_LED_LEVEL LED_LEVEL
#ifndef ZSA_SAFE_RANGE
#define ZSA_SAFE_RANGE SAFE_RANGE
#endif

enum custom_keycodes {
  RGB_SLD = ZSA_SAFE_RANGE,
  PLAY_EVANGELION,
};

// Opening melody of "A Cruel Angel's Thesis" in C minor (original key).
// Durations use 1/64-beat units (64 = quarter note at 76 BPM);
// 4-unit rests separate repeated pitches so consecutive notes articulate clearly.
float evangelion_theme[][2] = SONG(
  // Bar 1: "Zan-ko-ku na ten-" (C5, Eb5, F5, Eb5, F5)
  M__NOTE(_C5, 64), M__NOTE(_EF5, 64),
  M__NOTE(_F5, 48), M__NOTE(_EF5, 48), M__NOTE(_F5, 28), M__NOTE(_REST, 4),
  // Bar 2: "shi no you ni" (F5, F5, Bb5, Ab5, G5, F5, G5)
  M__NOTE(_F5, 28), M__NOTE(_REST, 4), M__NOTE(_F5, 32), M__NOTE(_BF5, 32), M__NOTE(_AF5, 32),
  M__NOTE(_G5, 16), M__NOTE(_F5, 32), M__NOTE(_G5, 64), M__NOTE(_REST, 16),
  // Bar 3: "Shou-nen yo shin-wa" (G5, Bb5, C6, F5, Eb5)
  M__NOTE(_G5, 64), M__NOTE(_BF5, 64), M__NOTE(_C6, 48),
  M__NOTE(_F5, 48), M__NOTE(_EF5, 32),
  // Bar 4+: "ni na-re" (Bb5, Bb5, G5, Bb5, Bb5, C6)
  M__NOTE(_BF5, 28), M__NOTE(_REST, 4), M__NOTE(_BF5, 32), M__NOTE(_G5, 32), M__NOTE(_BF5, 28), M__NOTE(_REST, 4),
  M__NOTE(_BF5, 48), M__NOTE(_C6, 160)
);

static bool evangelion_tempo_active = false;

// USB Raw HID Jukebox protocol (coexists with ZSA Oryx / Keymapp via --wrap=raw_hid_receive).
#define JUKEBOX_HID_MAGIC_0  0xAE
#define JUKEBOX_HID_MAGIC_1  0x56
#define JUKEBOX_PROTOCOL_VER 1
#define JUKEBOX_MAX_NOTES    512
#define JUKEBOX_RAW_EPSIZE   32

enum jukebox_hid_cmd {
  JUKEBOX_CMD_NONE       = 0x00,
  JUKEBOX_CMD_PING       = 0x01,
  JUKEBOX_CMD_TONE       = 0x02,
  JUKEBOX_CMD_STOP       = 0x03,
  JUKEBOX_CMD_BUF_CLEAR  = 0x04,
  JUKEBOX_CMD_BUF_APPEND = 0x05,
  JUKEBOX_CMD_BUF_PLAY   = 0x06,
};

static float             jukebox_buf[JUKEBOX_MAX_NOTES][2];
static volatile uint16_t jukebox_buf_len          = 0;
static volatile uint8_t  jukebox_pending_cmd      = JUKEBOX_CMD_NONE;
static volatile uint16_t jukebox_pending_freq_x10 = 0;
static volatile uint16_t jukebox_pending_dur_ms   = 0;
static volatile uint8_t  jukebox_pending_tempo    = 120;
static volatile bool     jukebox_pending_loop     = false;

static bool     jukebox_tempo_active = false;
static bool     jukebox_tone_active  = false;
static uint32_t jukebox_tone_start   = 0;
static uint16_t jukebox_tone_dur_ms  = 0;

static void jukebox_stop_playback(void) {
  audio_stop_all();
  if (evangelion_tempo_active || jukebox_tempo_active) {
    audio_set_tempo(120);
  }
  evangelion_tempo_active = false;
  jukebox_tempo_active    = false;
  jukebox_tone_active     = false;
}

extern void __real_raw_hid_receive(uint8_t *data, uint8_t length);
void        __wrap_raw_hid_receive(uint8_t *data, uint8_t length);

void __wrap_raw_hid_receive(uint8_t *data, uint8_t length) {
  if (length < 4 || data[0] != JUKEBOX_HID_MAGIC_0 || data[1] != JUKEBOX_HID_MAGIC_1) {
    __real_raw_hid_receive(data, length);
    return;
  }

  uint8_t cmd = data[2];
  switch (cmd) {
    case JUKEBOX_CMD_PING: {
      uint8_t  resp[JUKEBOX_RAW_EPSIZE] = {0};
      uint16_t cur_len                  = jukebox_buf_len;
      resp[0] = JUKEBOX_HID_MAGIC_0;
      resp[1] = JUKEBOX_HID_MAGIC_1;
      resp[2] = 0x81;
      resp[3] = JUKEBOX_PROTOCOL_VER;
      resp[4] = (audio_is_playing_melody() || jukebox_tone_active) ? 1 : 0;
      resp[5] = (uint8_t)(cur_len & 0xFF);
      resp[6] = (uint8_t)((cur_len >> 8) & 0xFF);
      resp[7] = (uint8_t)(JUKEBOX_MAX_NOTES & 0xFF);
      resp[8] = (uint8_t)((JUKEBOX_MAX_NOTES >> 8) & 0xFF);
      raw_hid_send(resp, JUKEBOX_RAW_EPSIZE);
      break;
    }
    case JUKEBOX_CMD_TONE:
      if (length >= 7) {
        jukebox_pending_freq_x10 = (uint16_t)data[3] | ((uint16_t)data[4] << 8);
        jukebox_pending_dur_ms   = (uint16_t)data[5] | ((uint16_t)data[6] << 8);
        jukebox_pending_cmd      = JUKEBOX_CMD_TONE;
      }
      break;
    case JUKEBOX_CMD_STOP:
      jukebox_pending_cmd = JUKEBOX_CMD_STOP;
      break;
    case JUKEBOX_CMD_BUF_CLEAR:
      jukebox_buf_len     = 0;
      jukebox_pending_cmd = JUKEBOX_CMD_STOP;
      break;
    case JUKEBOX_CMD_BUF_APPEND: {
      uint8_t count = data[3];
      if (count > 7) {
        count = 7;
      }
      uint16_t idx = jukebox_buf_len;
      for (uint8_t i = 0; i < count; i++) {
        uint8_t offset = (uint8_t)(4 + i * 4);
        if ((uint16_t)(offset + 3) >= (uint16_t)length || idx >= JUKEBOX_MAX_NOTES) {
          break;
        }
        uint16_t freq_x10   = (uint16_t)data[offset] | ((uint16_t)data[offset + 1] << 8);
        uint16_t dur        = (uint16_t)data[offset + 2] | ((uint16_t)data[offset + 3] << 8);
        jukebox_buf[idx][0] = (float)freq_x10 / 10.0f;
        jukebox_buf[idx][1] = (float)dur;
        idx++;
      }
      jukebox_buf_len = idx;
      break;
    }
    case JUKEBOX_CMD_BUF_PLAY:
      if (length >= 5) {
        uint8_t tempo = data[3];
        if (tempo < 20) {
          tempo = 120;
        }
        jukebox_pending_tempo = tempo;
        jukebox_pending_loop  = (data[4] != 0);
        jukebox_pending_cmd   = JUKEBOX_CMD_BUF_PLAY;
      }
      break;
    default:
      break;
  }
}

void housekeeping_task_user(void) {
  uint8_t cmd = jukebox_pending_cmd;
  if (cmd != JUKEBOX_CMD_NONE) {
    jukebox_pending_cmd = JUKEBOX_CMD_NONE;
    switch (cmd) {
      case JUKEBOX_CMD_STOP:
        jukebox_stop_playback();
        break;
      case JUKEBOX_CMD_TONE: {
        uint16_t freq_x10 = jukebox_pending_freq_x10;
        uint16_t dur_ms   = jukebox_pending_dur_ms;
        audio_stop_all();
        evangelion_tempo_active = false;
        jukebox_tempo_active    = false;
        if (freq_x10 > 0 && dur_ms > 0) {
          audio_play_tone((float)freq_x10 / 10.0f);
          jukebox_tone_active = true;
          jukebox_tone_start  = timer_read32();
          jukebox_tone_dur_ms = dur_ms;
        } else {
          jukebox_tone_active = false;
        }
        break;
      }
      case JUKEBOX_CMD_BUF_PLAY: {
        uint16_t play_len = jukebox_buf_len;
        jukebox_stop_playback();
        if (play_len > 0) {
          audio_set_tempo(jukebox_pending_tempo);
          jukebox_tempo_active = true;
          audio_play_melody(&jukebox_buf, play_len, jukebox_pending_loop);
        }
        break;
      }
      default:
        break;
    }
  }

  if (jukebox_tone_active && timer_elapsed32(jukebox_tone_start) >= (uint32_t)jukebox_tone_dur_ms) {
    audio_stop_all();
    jukebox_tone_active = false;
  }
}



const uint16_t PROGMEM keymaps[][MATRIX_ROWS][MATRIX_COLS] = {
  [0] = LAYOUT_moonlander(
    KC_ESCAPE,      KC_1,           KC_2,           KC_3,           KC_4,           KC_5,           KC_RBRC,                                        KC_EQUAL,       KC_6,           KC_7,           KC_8,           KC_9,           KC_0,           KC_BSPC,        
    KC_TAB,         KC_Q,           KC_W,           KC_E,           KC_R,           KC_T,           KC_LBRC,                                        KC_MINUS,       KC_Y,           KC_U,           KC_I,           KC_O,           KC_P,           KC_QUOTE,       
    KC_BSPC,        KC_A,           KC_S,           KC_D,           KC_F,           KC_G,           LALT(LSFT(KC_LEFT_CTRL)),                                                                KC_DELETE,      KC_H,           KC_J,           KC_K,           KC_L,           KC_SCLN,        KC_ENTER,       
    KC_LEFT_SHIFT,  KC_Z,           KC_X,           KC_C,           KC_V,           KC_B,                                           KC_N,           KC_M,           KC_COMMA,       KC_DOT,         KC_SLASH,       KC_GRAVE,       
    KC_LEFT_CTRL,   KC_LEFT_GUI,    KC_LEFT_ALT,    KC_LEFT,        KC_RIGHT,       TG(2),                                                                                                          MU_TOGG,        KC_UP,          KC_DOWN,        KC_HOME,        KC_END,         KC_BSLS,        
    KC_SPACE,       KC_BSPC,        KC_DELETE,                      MO(1),          KC_BSPC,        KC_ENTER
  ),
  [1] = LAYOUT_moonlander(
    KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,                                          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          PLAY_EVANGELION,
    KC_NO,          KC_NO,          KC_MS_UP,       KC_NO,          KC_NO,          KC_NO,          KC_NO,                                          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_NO,          KC_MS_LEFT,     KC_MS_DOWN,     KC_MS_RIGHT,    KC_NO,          KC_NO,          KC_NO,                                                                          KC_NO,          KC_NO,          KC_MS_WH_UP,    KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,                                          KC_MS_WH_LEFT,  KC_MS_WH_DOWN,  KC_MS_WH_RIGHT, KC_NO,          KC_NO,          KC_NO,          
    KC_ESCAPE,      KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,                                                                                                          KC_TRANSPARENT, KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_ESCAPE,      
    KC_MS_BTN1,     KC_MS_BTN3,     KC_TRANSPARENT,                 KC_TRANSPARENT, KC_NO,          KC_NO
  ),
  [2] = LAYOUT_moonlander(
    KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT,                                 KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT,                                 KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT,                                                                 KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT,                                 KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_TRANSPARENT, KC_NO,          KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT,                                                                                                 KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          
    KC_TRANSPARENT, KC_TRANSPARENT, KC_TRANSPARENT,                 KC_NO,          KC_NO,          KC_NO
  ),
};





extern rgb_config_t rgb_matrix_config;

RGB hsv_to_rgb_with_value(HSV hsv) {
  RGB rgb = hsv_to_rgb( hsv );
  float f = (float)rgb_matrix_config.hsv.v / UINT8_MAX;
  return (RGB){ f * rgb.r, f * rgb.g, f * rgb.b };
}

void keyboard_post_init_user(void) {
  rgb_matrix_enable();
}

const uint8_t PROGMEM ledmap[][RGB_MATRIX_LED_COUNT][3] = {
    [0] = { {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234}, {14,255,234} },

    [1] = { {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {61,69,96}, {61,69,96}, {61,69,96}, {252,255,255}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {61,69,96}, {61,69,96}, {61,69,96}, {252,255,255} },

    [2] = { {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {0,245,245}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {41,255,255}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245}, {0,245,245} },

};

void set_layer_color(int layer) {
  for (int i = 0; i < RGB_MATRIX_LED_COUNT; i++) {
    HSV hsv = {
      .h = pgm_read_byte(&ledmap[layer][i][0]),
      .s = pgm_read_byte(&ledmap[layer][i][1]),
      .v = pgm_read_byte(&ledmap[layer][i][2]),
    };
    if (!hsv.h && !hsv.s && !hsv.v) {
        rgb_matrix_set_color( i, 0, 0, 0 );
    } else {
        RGB rgb = hsv_to_rgb_with_value(hsv);
        rgb_matrix_set_color(i, rgb.r, rgb.g, rgb.b);
    }
  }
}

bool rgb_matrix_indicators_user(void) {
  if (!audio_is_playing_melody() && (evangelion_tempo_active || jukebox_tempo_active)) {
    audio_set_tempo(120);
    evangelion_tempo_active = false;
    jukebox_tempo_active    = false;
  }
  if (rawhid_state.rgb_control) {
      return false;
  }
  if (audio_is_playing_melody() || jukebox_tone_active) {
    uint16_t step = timer_read() / 100;
    uint8_t pulse = step % 32;
    if (pulse > 15) {
      pulse = 31 - pulse;
    }
    uint8_t value = 120 + pulse * 8;

    for (int i = 0; i < RGB_MATRIX_LED_COUNT; i++) {
      HSV hsv = {.s = 255, .v = value};
      switch ((i / 5 + step / 3) % 3) {
        case 0:
          hsv.h = 205;  // EVA purple
          break;
        case 1:
          hsv.h = 88;   // EVA green
          break;
        default:
          hsv.h = 222;  // violet accent
          break;
      }
      RGB rgb = hsv_to_rgb_with_value(hsv);
      rgb_matrix_set_color(i, rgb.r, rgb.g, rgb.b);
    }
    return true;
  }
  if (!keyboard_config.disable_layer_led) { 
    switch (biton32(layer_state)) {
      case 0:
        set_layer_color(0);
        break;
      case 1:
        set_layer_color(1);
        break;
      case 2:
        set_layer_color(2);
        break;
     default:
        if (rgb_matrix_get_flags() == LED_FLAG_NONE) {
          rgb_matrix_set_color_all(0, 0, 0);
        }
    }
  } else {
    if (rgb_matrix_get_flags() == LED_FLAG_NONE) {
      rgb_matrix_set_color_all(0, 0, 0);
    }
  }

  return true;
}




bool process_record_user(uint16_t keycode, keyrecord_t *record) {
  switch (keycode) {
  case QK_MODS ... QK_MODS_MAX:
    // Mouse and consumer keys (volume, media) with modifiers work inconsistently across operating systems,
    // this makes sure that modifiers are always applied to the key that was pressed.
    if (IS_MOUSE_KEYCODE(QK_MODS_GET_BASIC_KEYCODE(keycode))) {
      if (record->event.pressed) {
        add_mods(QK_MODS_GET_MODS(keycode));
        send_keyboard_report();
        wait_ms(2);
        register_code(QK_MODS_GET_BASIC_KEYCODE(keycode));
        return false;
      } else {
        wait_ms(2);
        del_mods(QK_MODS_GET_MODS(keycode));
      }
    }
    break;

    case RGB_SLD:
        if (rawhid_state.rgb_control) {
            return false;
        }
        if (record->event.pressed) {
            rgblight_mode(1);
        }
        return false;

    case PLAY_EVANGELION:
        if (record->event.pressed) {
            if (audio_is_playing_melody() || jukebox_tone_active) {
                jukebox_stop_playback();
            } else {
                audio_set_tempo(76);
                evangelion_tempo_active = true;
                PLAY_SONG(evangelion_theme);
            }
        }
        return false;
  }
  return true;
}

