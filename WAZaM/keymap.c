#include QMK_KEYBOARD_H
#include "version.h"
#include "raw_hid.h"
#include <hal.h>
#include <string.h>
#define MOON_LED_LEVEL LED_LEVEL
#ifndef ZSA_SAFE_RANGE
#define ZSA_SAFE_RANGE SAFE_RANGE
#endif

enum custom_keycodes {
  RGB_SLD = ZSA_SAFE_RANGE,
  STOP_SONG,
  PLAY_SLOT_1,
  PLAY_SLOT_2,
  PLAY_SLOT_3,
  PLAY_SLOT_4,
  PLAY_SLOT_5,
  PLAY_SLOT_6,
  PLAY_SLOT_7,
  PLAY_SLOT_8,
  PLAY_SLOT_9,
  PLAY_SLOT_10,
};

// USB Raw HID Jukebox protocol + STM32F303 persistent song slots (coexists with ZSA Oryx / Keymapp).
#define JUKEBOX_HID_MAGIC_0    0xAE
#define JUKEBOX_HID_MAGIC_1    0x56
#define JUKEBOX_PROTOCOL_VER   5
#define JUKEBOX_MAX_NOTES      512
#define JUKEBOX_RAW_EPSIZE     32
#define JUKEBOX_SLOT_COUNT     10
#define JUKEBOX_FLASH_PAGES    ((JUKEBOX_SLOT_COUNT + 1UL) / 2UL)
#define JUKEBOX_SLOT_MAX_NOTES 252
#define JUKEBOX_SLOT_MAGIC     0x534E4731UL  // "SNG1" (saved song)
#define JUKEBOX_EMPTY_MAGIC    0x534E4730UL  // "SNG0" (formatted empty slot)
#define JUKEBOX_FLASH_PAGE_SZ  2048UL        // 2 KB page size on STM32F303

#define JB_FLASH_KEY1          0x45670123UL
#define JB_FLASH_KEY2          0xCDEF89ABUL
#define JB_FLASH_CR_PG_BIT     0x00000001UL
#define JB_FLASH_CR_PER_BIT    0x00000002UL
#define JB_FLASH_CR_STRT_BIT   0x00000040UL
#define JB_FLASH_CR_LOCK_BIT   0x00000080UL
#define JB_FLASH_SR_BSY_BIT    0x00000001UL
#define JB_FLASH_SR_CLEAR_MASK 0x00000034UL

enum jukebox_hid_cmd {
  JUKEBOX_CMD_NONE       = 0x00,
  JUKEBOX_CMD_PING       = 0x01,
  JUKEBOX_CMD_TONE       = 0x02,
  JUKEBOX_CMD_STOP       = 0x03,
  JUKEBOX_CMD_BUF_CLEAR  = 0x04,
  JUKEBOX_CMD_BUF_APPEND = 0x05,
  JUKEBOX_CMD_BUF_PLAY   = 0x06,
  JUKEBOX_CMD_SLOT_SAVE  = 0x07,
  JUKEBOX_CMD_SLOT_PLAY  = 0x08,
  JUKEBOX_CMD_SLOT_CLEAR = 0x09,
  JUKEBOX_CMD_SLOT_INFO  = 0x0A,
  JUKEBOX_CMD_SLOT_SWAP  = 0x0B,
  JUKEBOX_CMD_SLOT_READ  = 0x0C,
};

typedef struct {
  uint16_t freq_x10;
  uint16_t dur_units;
} jukebox_packed_note_t;

typedef struct {
  uint32_t              magic;
  uint16_t              note_count;
  uint8_t               tempo_bpm;
  uint8_t               loop;
  uint8_t               title[8];
  jukebox_packed_note_t notes[JUKEBOX_SLOT_MAX_NOTES];
} jukebox_flash_slot_t;

_Static_assert(sizeof(jukebox_flash_slot_t) == 1024, "jukebox_flash_slot_t must be 1024 bytes");

static union {
  float                notes[JUKEBOX_MAX_NOTES][2];
  jukebox_flash_slot_t swap_slots[2];
} jukebox_ram;
static union {
  uint16_t             halfwords[JUKEBOX_FLASH_PAGE_SZ / 2];
  jukebox_flash_slot_t slots[2];
} jukebox_page_scratch;
static volatile uint16_t jukebox_buf_len          = 0;
static volatile uint8_t  jukebox_pending_cmd      = JUKEBOX_CMD_NONE;
static volatile uint16_t jukebox_pending_freq_x10 = 0;
static volatile uint16_t jukebox_pending_dur_ms   = 0;
static volatile uint8_t  jukebox_pending_tempo    = 120;
static volatile bool     jukebox_pending_loop     = false;
static volatile uint8_t  jukebox_pending_slot     = 0;
static volatile uint8_t  jukebox_pending_slot_b   = 0;
static uint8_t           jukebox_pending_title[8] = {0};

static bool     jukebox_tempo_active = false;
static bool     jukebox_tone_active  = false;
static int8_t   jukebox_active_slot  = -1;
static uint32_t jukebox_tone_start   = 0;
static uint16_t jukebox_tone_dur_ms  = 0;

static uint16_t jukebox_flash_kb(void) {
  uint16_t kb = *(const volatile uint16_t *)0x1FFFF7CCUL;
  if (kb != 64 && kb != 128 && kb != 256 && kb != 512) {
    return 256;
  }
  return kb;
}

static uint32_t jukebox_storage_base(void) {
  return 0x08000000UL + ((uint32_t)jukebox_flash_kb() * 1024UL) - (JUKEBOX_FLASH_PAGES * JUKEBOX_FLASH_PAGE_SZ);
}

static const jukebox_flash_slot_t *jukebox_get_slot(uint8_t slot_idx) {
  if (slot_idx >= JUKEBOX_SLOT_COUNT) {
    return NULL;
  }
  uint32_t addr = jukebox_storage_base() + ((uint32_t)slot_idx * (uint32_t)sizeof(jukebox_flash_slot_t));
  return (const jukebox_flash_slot_t *)(uintptr_t)addr;
}

static bool jukebox_slot_is_valid(uint8_t slot_idx) {
  const jukebox_flash_slot_t *s = jukebox_get_slot(slot_idx);
  return s != NULL && s->magic == JUKEBOX_SLOT_MAGIC && s->note_count > 0 && s->note_count <= JUKEBOX_SLOT_MAX_NOTES;
}

static uint16_t jukebox_slot_mask(void) {
  uint16_t mask = 0;
  for (uint8_t i = 0; i < JUKEBOX_SLOT_COUNT; i++) {
    if (jukebox_slot_is_valid(i)) {
      mask |= (uint16_t)(1U << i);
    }
  }
  return mask;
}

static void jukebox_stop_playback(void) {
  audio_stop_all();
  if (jukebox_tempo_active) {
    audio_set_tempo(120);
  }
  jukebox_tempo_active = false;
  jukebox_tone_active  = false;
  jukebox_active_slot  = -1;
}

static void jukebox_format_empty_slot(jukebox_flash_slot_t *s) {
  memset(s, 0xFF, sizeof(jukebox_flash_slot_t));
  s->magic      = JUKEBOX_EMPTY_MAGIC;
  s->note_count = 0;
  s->tempo_bpm  = 120;
  s->loop       = 0;
  memset(s->title, 0, sizeof(s->title));
}

static bool jukebox_page_is_safe(uint32_t page_addr) {
  const jukebox_flash_slot_t *s0 = (const jukebox_flash_slot_t *)(uintptr_t)page_addr;
  const jukebox_flash_slot_t *s1 = (const jukebox_flash_slot_t *)(uintptr_t)(page_addr + sizeof(jukebox_flash_slot_t));
  bool s0_known = (s0->magic == JUKEBOX_SLOT_MAGIC || s0->magic == JUKEBOX_EMPTY_MAGIC);
  bool s1_known = (s1->magic == JUKEBOX_SLOT_MAGIC || s1->magic == JUKEBOX_EMPTY_MAGIC);
  if (s0_known && s1_known) {
    return true;
  }
  const uint32_t *words = (const uint32_t *)(uintptr_t)page_addr;
  for (uint32_t i = 0; i < (JUKEBOX_FLASH_PAGE_SZ / 4UL); i++) {
    if (words[i] != 0xFFFFFFFFUL) {
      return false;
    }
  }
  return true;
}

static bool jukebox_flash_program_page(uint32_t page_addr) {
  chSysLock();
  while ((FLASH->SR & JB_FLASH_SR_BSY_BIT) != 0U) {}
  if ((FLASH->CR & JB_FLASH_CR_LOCK_BIT) != 0U) {
    FLASH->KEYR = JB_FLASH_KEY1;
    FLASH->KEYR = JB_FLASH_KEY2;
  }
  FLASH->SR = JB_FLASH_SR_CLEAR_MASK;

  FLASH->CR |= JB_FLASH_CR_PER_BIT;
  FLASH->AR  = page_addr;
  FLASH->CR |= JB_FLASH_CR_STRT_BIT;
  while ((FLASH->SR & JB_FLASH_SR_BSY_BIT) != 0U) {}
  FLASH->CR &= ~JB_FLASH_CR_PER_BIT;

  volatile uint16_t *flash_hw = (volatile uint16_t *)(uintptr_t)page_addr;
  for (uint32_t i = 0; i < (JUKEBOX_FLASH_PAGE_SZ / 2UL); i++) {
    uint16_t val = jukebox_page_scratch.halfwords[i];
    if (val == 0xFFFFU) {
      continue;
    }
    FLASH->CR |= JB_FLASH_CR_PG_BIT;
    flash_hw[i] = val;
    while ((FLASH->SR & JB_FLASH_SR_BSY_BIT) != 0U) {}
    FLASH->CR &= ~JB_FLASH_CR_PG_BIT;
  }

  FLASH->CR |= JB_FLASH_CR_LOCK_BIT;
  chSysUnlock();

  return memcmp((const void *)(uintptr_t)page_addr, &jukebox_page_scratch, JUKEBOX_FLASH_PAGE_SZ) == 0;
}

static bool jukebox_write_slot_flash(uint8_t slot_idx, bool clear_only, uint8_t tempo_bpm, bool loop, const uint8_t title[8]) {
  if (slot_idx >= JUKEBOX_SLOT_COUNT) {
    return false;
  }
  uint32_t page_idx    = (uint32_t)(slot_idx / 2U);
  uint32_t in_page_idx = (uint32_t)(slot_idx % 2U);
  uint32_t page_addr   = jukebox_storage_base() + (page_idx * JUKEBOX_FLASH_PAGE_SZ);

  if (!jukebox_page_is_safe(page_addr)) {
    return false;
  }

  memcpy(&jukebox_page_scratch, (const void *)(uintptr_t)page_addr, JUKEBOX_FLASH_PAGE_SZ);
  jukebox_flash_slot_t *slots = jukebox_page_scratch.slots;

  jukebox_flash_slot_t *sibling = &slots[1U - in_page_idx];
  if (sibling->magic != JUKEBOX_SLOT_MAGIC && sibling->magic != JUKEBOX_EMPTY_MAGIC) {
    jukebox_format_empty_slot(sibling);
  }

  jukebox_flash_slot_t *dst = &slots[in_page_idx];
  if (clear_only || jukebox_buf_len == 0) {
    jukebox_format_empty_slot(dst);
  } else {
    uint16_t count = jukebox_buf_len;
    if (count > JUKEBOX_SLOT_MAX_NOTES) {
      count = JUKEBOX_SLOT_MAX_NOTES;
    }
    memset(dst, 0xFF, sizeof(jukebox_flash_slot_t));
    dst->magic      = JUKEBOX_SLOT_MAGIC;
    dst->note_count = count;
    dst->tempo_bpm  = (tempo_bpm < 20) ? 120 : tempo_bpm;
    dst->loop       = loop ? 1 : 0;
    memcpy(dst->title, title, 8);
    dst->title[7] = 0;
    for (uint16_t i = 0; i < count; i++) {
      float f = jukebox_ram.notes[i][0] * 10.0f + 0.5f;
      float d = jukebox_ram.notes[i][1] + 0.5f;
      dst->notes[i].freq_x10  = (f <= 0.0f) ? 0 : ((f > 65535.0f) ? 65535 : (uint16_t)f);
      dst->notes[i].dur_units = (d < 1.0f) ? 1 : ((d > 65535.0f) ? 65535 : (uint16_t)d);
    }
  }

  jukebox_stop_playback();
  return jukebox_flash_program_page(page_addr);
}

static bool jukebox_swap_slots_flash(uint8_t slot_a, uint8_t slot_b) {
  if (slot_a >= JUKEBOX_SLOT_COUNT || slot_b >= JUKEBOX_SLOT_COUNT || slot_a == slot_b) {
    return false;
  }
  uint32_t page_a      = (uint32_t)(slot_a / 2U);
  uint32_t page_b      = (uint32_t)(slot_b / 2U);
  uint32_t in_page_a   = (uint32_t)(slot_a % 2U);
  uint32_t in_page_b   = (uint32_t)(slot_b % 2U);
  uint32_t page_a_addr = jukebox_storage_base() + (page_a * JUKEBOX_FLASH_PAGE_SZ);
  uint32_t page_b_addr = jukebox_storage_base() + (page_b * JUKEBOX_FLASH_PAGE_SZ);

  if (!jukebox_page_is_safe(page_a_addr) || !jukebox_page_is_safe(page_b_addr)) {
    return false;
  }

  jukebox_stop_playback();
  jukebox_buf_len = 0;

  if (page_a == page_b) {
    memcpy(&jukebox_page_scratch, (const void *)(uintptr_t)page_a_addr, JUKEBOX_FLASH_PAGE_SZ);
    jukebox_flash_slot_t tmp      = jukebox_page_scratch.slots[0];
    jukebox_page_scratch.slots[0] = jukebox_page_scratch.slots[1];
    jukebox_page_scratch.slots[1] = tmp;
    for (uint8_t k = 0; k < 2; k++) {
      if (jukebox_page_scratch.slots[k].magic != JUKEBOX_SLOT_MAGIC &&
          jukebox_page_scratch.slots[k].magic != JUKEBOX_EMPTY_MAGIC) {
        jukebox_format_empty_slot(&jukebox_page_scratch.slots[k]);
      }
    }
    return jukebox_flash_program_page(page_a_addr);
  }

  // Different pages: stage copies in jukebox_ram.swap_slots (playback is stopped).
  memcpy(&jukebox_ram.swap_slots[0], jukebox_get_slot(slot_a), sizeof(jukebox_flash_slot_t));
  memcpy(&jukebox_ram.swap_slots[1], jukebox_get_slot(slot_b), sizeof(jukebox_flash_slot_t));
  if (jukebox_ram.swap_slots[0].magic != JUKEBOX_SLOT_MAGIC) {
    jukebox_format_empty_slot(&jukebox_ram.swap_slots[0]);
  }
  if (jukebox_ram.swap_slots[1].magic != JUKEBOX_SLOT_MAGIC) {
    jukebox_format_empty_slot(&jukebox_ram.swap_slots[1]);
  }

  memcpy(&jukebox_page_scratch, (const void *)(uintptr_t)page_a_addr, JUKEBOX_FLASH_PAGE_SZ);
  jukebox_page_scratch.slots[in_page_a] = jukebox_ram.swap_slots[1];
  if (jukebox_page_scratch.slots[1U - in_page_a].magic != JUKEBOX_SLOT_MAGIC &&
      jukebox_page_scratch.slots[1U - in_page_a].magic != JUKEBOX_EMPTY_MAGIC) {
    jukebox_format_empty_slot(&jukebox_page_scratch.slots[1U - in_page_a]);
  }
  if (!jukebox_flash_program_page(page_a_addr)) {
    return false;
  }

  memcpy(&jukebox_page_scratch, (const void *)(uintptr_t)page_b_addr, JUKEBOX_FLASH_PAGE_SZ);
  jukebox_page_scratch.slots[in_page_b] = jukebox_ram.swap_slots[0];
  if (jukebox_page_scratch.slots[1U - in_page_b].magic != JUKEBOX_SLOT_MAGIC &&
      jukebox_page_scratch.slots[1U - in_page_b].magic != JUKEBOX_EMPTY_MAGIC) {
    jukebox_format_empty_slot(&jukebox_page_scratch.slots[1U - in_page_b]);
  }
  return jukebox_flash_program_page(page_b_addr);
}

static void jukebox_play_slot(uint8_t slot_idx) {
  jukebox_stop_playback();
  if (!jukebox_slot_is_valid(slot_idx)) {
    // Brief low boop indicating empty slot
    audio_play_tone(180.0f);
    jukebox_tone_active = true;
    jukebox_tone_start  = timer_read32();
    jukebox_tone_dur_ms = 50;
    return;
  }
  const jukebox_flash_slot_t *s = jukebox_get_slot(slot_idx);
  uint16_t count                = s->note_count;
  for (uint16_t i = 0; i < count; i++) {
    jukebox_ram.notes[i][0] = (float)s->notes[i].freq_x10 / 10.0f;
    jukebox_ram.notes[i][1] = (float)s->notes[i].dur_units;
  }
  jukebox_buf_len      = count;
  audio_set_tempo(s->tempo_bpm < 20 ? 120 : s->tempo_bpm);
  jukebox_tempo_active = true;
  jukebox_active_slot  = (int8_t)slot_idx;
  audio_play_melody(&jukebox_ram.notes, count, s->loop != 0);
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
      uint16_t fkb                      = jukebox_flash_kb();
      uint16_t mask                     = jukebox_slot_mask();
      resp[0]  = JUKEBOX_HID_MAGIC_0;
      resp[1]  = JUKEBOX_HID_MAGIC_1;
      resp[2]  = 0x81;
      resp[3]  = JUKEBOX_PROTOCOL_VER;
      resp[4]  = (audio_is_playing_melody() || jukebox_tone_active) ? 1 : 0;
      resp[5]  = (uint8_t)(cur_len & 0xFF);
      resp[6]  = (uint8_t)((cur_len >> 8) & 0xFF);
      resp[7]  = (uint8_t)(JUKEBOX_MAX_NOTES & 0xFF);
      resp[8]  = (uint8_t)((JUKEBOX_MAX_NOTES >> 8) & 0xFF);
      resp[9]  = JUKEBOX_SLOT_COUNT;
      resp[10] = (uint8_t)(fkb & 0xFF);
      resp[11] = (uint8_t)((fkb >> 8) & 0xFF);
      resp[12] = JUKEBOX_SLOT_MAX_NOTES;
      resp[13] = (uint8_t)(mask & 0xFF);
      resp[14] = (uint8_t)((mask >> 8) & 0xFF);
      raw_hid_send(resp, JUKEBOX_RAW_EPSIZE);
      break;
    }
    case JUKEBOX_CMD_SLOT_INFO: {
      uint8_t  slot_idx                 = data[3];
      uint8_t  resp[JUKEBOX_RAW_EPSIZE] = {0};
      resp[0] = JUKEBOX_HID_MAGIC_0;
      resp[1] = JUKEBOX_HID_MAGIC_1;
      resp[2] = 0x8A;
      resp[3] = slot_idx;
      if (jukebox_slot_is_valid(slot_idx)) {
        const jukebox_flash_slot_t *s = jukebox_get_slot(slot_idx);
        resp[4] = 1;
        resp[5] = (uint8_t)(s->note_count & 0xFF);
        resp[6] = (uint8_t)((s->note_count >> 8) & 0xFF);
        resp[7] = s->tempo_bpm;
        resp[8] = s->loop;
        memcpy(&resp[9], s->title, 8);
      }
      raw_hid_send(resp, JUKEBOX_RAW_EPSIZE);
      break;
    }
    case JUKEBOX_CMD_SLOT_READ: {
      uint8_t  slot_idx                 = data[3];
      uint16_t start_idx                = (length >= 6) ? ((uint16_t)data[4] | ((uint16_t)data[5] << 8)) : 0;
      uint8_t  resp[JUKEBOX_RAW_EPSIZE] = {0};
      resp[0] = JUKEBOX_HID_MAGIC_0;
      resp[1] = JUKEBOX_HID_MAGIC_1;
      resp[2] = 0x8C;
      resp[3] = slot_idx;
      resp[4] = (uint8_t)(start_idx & 0xFF);
      resp[5] = (uint8_t)((start_idx >> 8) & 0xFF);
      if (jukebox_slot_is_valid(slot_idx)) {
        const jukebox_flash_slot_t *s = jukebox_get_slot(slot_idx);
        resp[7] = 1;
        if (start_idx < s->note_count) {
          uint16_t avail = (uint16_t)(s->note_count - start_idx);
          uint8_t  count = (avail > 6U) ? 6U : (uint8_t)avail;
          resp[6] = count;
          for (uint8_t i = 0; i < count; i++) {
            uint8_t  off  = (uint8_t)(8U + i * 4U);
            uint16_t fx   = s->notes[start_idx + i].freq_x10;
            uint16_t dur  = s->notes[start_idx + i].dur_units;
            resp[off]     = (uint8_t)(fx & 0xFF);
            resp[off + 1] = (uint8_t)((fx >> 8) & 0xFF);
            resp[off + 2] = (uint8_t)(dur & 0xFF);
            resp[off + 3] = (uint8_t)((dur >> 8) & 0xFF);
          }
        }
      }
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
        uint16_t freq_x10     = (uint16_t)data[offset] | ((uint16_t)data[offset + 1] << 8);
        uint16_t dur          = (uint16_t)data[offset + 2] | ((uint16_t)data[offset + 3] << 8);
        jukebox_ram.notes[idx][0] = (float)freq_x10 / 10.0f;
        jukebox_ram.notes[idx][1] = (float)dur;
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
    case JUKEBOX_CMD_SLOT_SAVE:
      if (length >= 14 && data[3] < JUKEBOX_SLOT_COUNT) {
        jukebox_pending_slot  = data[3];
        jukebox_pending_tempo = (data[4] < 20) ? 120 : data[4];
        jukebox_pending_loop  = (data[5] != 0);
        memcpy(jukebox_pending_title, &data[6], 8);
        jukebox_pending_title[7] = 0;
        jukebox_pending_cmd      = JUKEBOX_CMD_SLOT_SAVE;
      }
      break;
    case JUKEBOX_CMD_SLOT_PLAY:
      if (data[3] < JUKEBOX_SLOT_COUNT) {
        jukebox_pending_slot = data[3];
        jukebox_pending_cmd  = JUKEBOX_CMD_SLOT_PLAY;
      }
      break;
    case JUKEBOX_CMD_SLOT_CLEAR:
      if (data[3] < JUKEBOX_SLOT_COUNT) {
        jukebox_pending_slot = data[3];
        jukebox_pending_cmd  = JUKEBOX_CMD_SLOT_CLEAR;
      }
      break;
    case JUKEBOX_CMD_SLOT_SWAP:
      if (length >= 5 && data[3] < JUKEBOX_SLOT_COUNT && data[4] < JUKEBOX_SLOT_COUNT) {
        jukebox_pending_slot   = data[3];
        jukebox_pending_slot_b = data[4];
        jukebox_pending_cmd    = JUKEBOX_CMD_SLOT_SWAP;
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
        jukebox_tempo_active = false;
        jukebox_active_slot  = -1;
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
          audio_play_melody(&jukebox_ram.notes, play_len, jukebox_pending_loop);
        }
        break;
      }
      case JUKEBOX_CMD_SLOT_SAVE:
      case JUKEBOX_CMD_SLOT_CLEAR: {
        uint8_t  slot_idx  = jukebox_pending_slot;
        bool     is_clear  = (cmd == JUKEBOX_CMD_SLOT_CLEAR);
        bool     ok        = jukebox_write_slot_flash(slot_idx, is_clear, jukebox_pending_tempo, jukebox_pending_loop, jukebox_pending_title);
        uint8_t  resp[JUKEBOX_RAW_EPSIZE] = {0};
        uint16_t saved_len = (!is_clear && ok && jukebox_slot_is_valid(slot_idx)) ? jukebox_get_slot(slot_idx)->note_count : 0;
        uint16_t mask      = jukebox_slot_mask();
        resp[0] = JUKEBOX_HID_MAGIC_0;
        resp[1] = JUKEBOX_HID_MAGIC_1;
        resp[2] = 0x87;
        resp[3] = ok ? 0 : 1;
        resp[4] = slot_idx;
        resp[5] = (uint8_t)(saved_len & 0xFF);
        resp[6] = (uint8_t)((saved_len >> 8) & 0xFF);
        resp[7] = (uint8_t)(mask & 0xFF);
        resp[8] = (uint8_t)((mask >> 8) & 0xFF);
        raw_hid_send(resp, JUKEBOX_RAW_EPSIZE);
        break;
      }
      case JUKEBOX_CMD_SLOT_PLAY:
        jukebox_play_slot(jukebox_pending_slot);
        break;
      case JUKEBOX_CMD_SLOT_SWAP: {
        uint8_t  slot_a = jukebox_pending_slot;
        uint8_t  slot_b = jukebox_pending_slot_b;
        bool     ok     = jukebox_swap_slots_flash(slot_a, slot_b);
        uint16_t mask   = jukebox_slot_mask();
        uint8_t  resp[JUKEBOX_RAW_EPSIZE] = {0};
        resp[0] = JUKEBOX_HID_MAGIC_0;
        resp[1] = JUKEBOX_HID_MAGIC_1;
        resp[2] = 0x8B;
        resp[3] = ok ? 0 : 1;
        resp[4] = slot_a;
        resp[5] = slot_b;
        resp[6] = (uint8_t)(mask & 0xFF);
        resp[7] = (uint8_t)((mask >> 8) & 0xFF);
        raw_hid_send(resp, JUKEBOX_RAW_EPSIZE);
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
    KC_BSPC,        KC_A,           KC_S,           KC_D,           KC_F,           KC_G,           KC_ENTER,                                                                       KC_DELETE,      KC_H,           KC_J,           KC_K,           KC_L,           KC_SCLN,        KC_ENTER,       
    KC_LEFT_SHIFT,  KC_Z,           KC_X,           KC_C,           KC_V,           KC_B,                                           KC_N,           KC_M,           KC_COMMA,       KC_DOT,         KC_SLASH,       KC_GRAVE,       
    KC_LEFT_CTRL,   KC_LEFT_GUI,    KC_LEFT_ALT,    KC_LEFT,        KC_RIGHT,       TG(2),                                                                                                          MU_TOGG,        KC_UP,          KC_DOWN,        KC_HOME,        KC_END,         KC_BSLS,        
    KC_SPACE,       KC_SCRL,        MO(1),                          MO(1),          KC_BSPC,        KC_ENTER
  ),
  [1] = LAYOUT_moonlander(
    KC_NO,          PLAY_SLOT_1,    PLAY_SLOT_2,    PLAY_SLOT_3,    PLAY_SLOT_4,    PLAY_SLOT_5,    KC_NO,                                          KC_NO,          PLAY_SLOT_6,    PLAY_SLOT_7,    PLAY_SLOT_8,    PLAY_SLOT_9,    PLAY_SLOT_10,   STOP_SONG,
    KC_NO,          KC_MS_WH_LEFT,  KC_MS_UP,       KC_MS_WH_RIGHT, KC_MS_WH_UP,    KC_NO,          KC_NO,                                          KC_NO,          KC_NO,          KC_KP_7,        KC_KP_8,        KC_KP_9,        KC_NO,          KC_NO,          
    KC_NO,          KC_MS_LEFT,     KC_MS_DOWN,     KC_MS_RIGHT,    KC_MS_WH_DOWN,  KC_NO,          KC_NO,                                                                          KC_NO,          KC_NO,          KC_KP_4,        KC_KP_5,        KC_KP_6,        KC_NO,          KC_NO,          
    KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,                                          KC_NO,          KC_KP_1,        KC_KP_2,        KC_KP_3,        KC_NO,          KC_NO,          
    KC_ESCAPE,      KC_NO,          KC_NO,          KC_NO,          KC_NO,          KC_NO,                                                                                                          KC_TRANSPARENT, KC_KP_0,        KC_NO,          KC_NO,          KC_NO,          KC_ESCAPE,      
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

    [1] = { {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {61,69,96}, {61,69,96}, {61,69,96}, {252,255,255}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {173,247,215}, {173,247,215}, {173,247,215}, {173,247,215}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {0,0,0}, {61,69,96}, {61,69,96}, {61,69,96}, {252,255,255} },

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

static bool wireless_eco_mode = false;

bool led_update_user(led_t led_state) {
  if (led_state.kana != wireless_eco_mode) {
    wireless_eco_mode = led_state.kana;
    if (wireless_eco_mode) {
      rgb_matrix_disable_noeeprom();
    } else {
      rgb_matrix_enable_noeeprom();
    }
  }
  return true;
}

bool rgb_matrix_indicators_user(void) {
  if (wireless_eco_mode) {
    rgb_matrix_set_color_all(0, 0, 0);
    return false;
  }
  if (!audio_is_playing_melody() && !jukebox_tone_active) {
    if (jukebox_tempo_active) {
      audio_set_tempo(120);
      jukebox_tempo_active = false;
    }
    jukebox_active_slot = -1;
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
      case 1: {
        set_layer_color(1);
        static const uint8_t slot_leds[JUKEBOX_SLOT_COUNT] = {
          5, 10, 15, 20, 25,
          61, 56, 51, 46, 41
        };
        for (uint8_t s = 0; s < JUKEBOX_SLOT_COUNT; s++) {
          HSV hsv = jukebox_slot_is_valid(s) ? (HSV){.h = 88, .s = 255, .v = 230} : (HSV){.h = 205, .s = 255, .v = 95};
          RGB rgb = hsv_to_rgb_with_value(hsv);
          rgb_matrix_set_color(slot_leds[s], rgb.r, rgb.g, rgb.b);
        }
        // Highlight STOP_SONG (top-right Bspc key, LED index 36) in soft red
        RGB stop_rgb = hsv_to_rgb_with_value((HSV){.h = 0, .s = 220, .v = 140});
        rgb_matrix_set_color(36, stop_rgb.r, stop_rgb.g, stop_rgb.b);
        break;
      }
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

    case STOP_SONG:
        if (record->event.pressed) {
            jukebox_stop_playback();
        }
        return false;

    case PLAY_SLOT_1 ... PLAY_SLOT_10:
        if (record->event.pressed) {
            uint8_t slot_idx = (uint8_t)(keycode - PLAY_SLOT_1);
            if ((audio_is_playing_melody() || jukebox_tone_active) && jukebox_active_slot == (int8_t)slot_idx) {
                jukebox_stop_playback();
            } else {
                jukebox_play_slot(slot_idx);
            }
        }
        return false;
  }
  return true;
}

