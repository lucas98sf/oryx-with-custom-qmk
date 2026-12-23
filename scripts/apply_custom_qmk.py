#!/usr/bin/env python3
"""
Idempotently re-apply custom Jukebox v5 + Eco Mode RGB hooks onto a fresh ZSA Oryx export.
Keeps Oryx edits on Layer 0, Layer 1 rows 2-6, Layer 2+, and SERIAL_NUMBER completely intact
so future Oryx -> main CI syncs never hit merge conflicts.
"""

from __future__ import annotations

import pathlib
import re
import sys

CUSTOM_KEYCODES = [
    "STOP_SONG",
    "PLAY_SLOT_1",
    "PLAY_SLOT_2",
    "PLAY_SLOT_3",
    "PLAY_SLOT_4",
    "PLAY_SLOT_5",
    "PLAY_SLOT_6",
    "PLAY_SLOT_7",
    "PLAY_SLOT_8",
    "PLAY_SLOT_9",
    "PLAY_SLOT_10",
]

LAYER1_ROW1 = (
    "    KC_NO,          PLAY_SLOT_1,    PLAY_SLOT_2,    PLAY_SLOT_3,    "
    "PLAY_SLOT_4,    PLAY_SLOT_5,    KC_NO,                                          "
    "KC_NO,          PLAY_SLOT_6,    PLAY_SLOT_7,    PLAY_SLOT_8,    "
    "PLAY_SLOT_9,    PLAY_SLOT_10,   STOP_SONG,"
)

WRAP_LDFLAG = "LDFLAGS += -Wl,--wrap=raw_hid_receive"


def patch_rules_mk(rules_path: pathlib.Path) -> None:
    text = rules_path.read_text(encoding="utf-8")
    if "Wl,--wrap=raw_hid_receive" not in text:
        sep = "" if text.endswith("\n") else "\n"
        text = f"{text}{sep}{WRAP_LDFLAG}\n"
        rules_path.write_text(text, encoding="utf-8", newline="\n")


def patch_keymap_c(keymap_path: pathlib.Path) -> None:
    text = keymap_path.read_text(encoding="utf-8")

    # 1. Add custom keycodes into enum custom_keycodes { ... };
    m_enum = re.search(r"(enum\s+custom_keycodes\s*\{)(.*?)(\};)", text, re.DOTALL)
    if not m_enum:
        raise RuntimeError("Could not find 'enum custom_keycodes' in keymap.c")
    enum_body = m_enum.group(2)
    missing_kcs = [kc for kc in CUSTOM_KEYCODES if not re.search(rf"\b{kc}\b", enum_body)]
    if missing_kcs:
        addition = "".join(f"  {kc},\n" for kc in missing_kcs)
        new_enum = f"{m_enum.group(1)}{enum_body.rstrip()}\n{addition}{m_enum.group(3)}"
        text = text[: m_enum.start()] + new_enum + text[m_enum.end() :]

    # 2. Insert #include "jukebox_custom.inc" right after enum custom_keycodes
    if '#include "jukebox_custom.inc"' not in text:
        m_enum2 = re.search(r"enum\s+custom_keycodes\s*\{.*?\};", text, re.DOTALL)
        assert m_enum2 is not None
        insert_at = m_enum2.end()
        text = (
            text[:insert_at]
            + '\n\n#include "jukebox_custom.inc"\n'
            + text[insert_at:]
        )

    # 3. Replace ONLY Row 1 of Layer [1] (preserves Oryx edits on rows 2-6!)
    m_layer1 = re.search(r"(\[1\]\s*=\s*LAYOUT_moonlander\(\s*\n)([^\n]+)", text)
    if not m_layer1:
        raise RuntimeError("Could not find '[1] = LAYOUT_moonlander(' in keymap.c")
    text = text[: m_layer1.start(2)] + LAYER1_ROW1 + text[m_layer1.end(2) :]

    # 4. Hook rgb_matrix_indicators_user()
    if "jukebox_rgb_pre_check()" not in text:
        new_text, n = re.subn(
            r"(bool\s+rgb_matrix_indicators_user\s*\(\s*void\s*\)\s*\{\s*\n)",
            r"\1  if (jukebox_rgb_pre_check()) {\n    return false;\n  }\n",
            text,
            count=1,
        )
        if n != 1:
            raise RuntimeError("Could not hook top of rgb_matrix_indicators_user()")
        text = new_text

    if "jukebox_rgb_playing_anim()" not in text:
        new_text, n = re.subn(
            r"(if\s*\(\s*rawhid_state\.rgb_control\s*\)\s*\{\s*\n\s*return\s+false;\s*\n\s*\}\s*\n)",
            r"\1  if (jukebox_rgb_playing_anim()) {\n    return true;\n  }\n",
            text,
            count=1,
        )
        if n != 1:
            raise RuntimeError("Could not hook animation check in rgb_matrix_indicators_user()")
        text = new_text

    if "jukebox_rgb_layer1_leds()" not in text:
        new_text, n = re.subn(
            r"(case\s+1\s*:\s*\n\s*set_layer_color\s*\(\s*1\s*\)\s*;\s*\n\s*break\s*;)",
            "    case 1:\n      set_layer_color(1);\n      jukebox_rgb_layer1_leds();\n      break;",
            text,
            count=1,
        )
        if n != 1:
            raise RuntimeError("Could not hook Layer 1 LEDs in rgb_matrix_indicators_user()")
        text = new_text

    # 5. Hook process_record_user()
    if "jukebox_process_record_hook(" not in text:
        m_pru = re.search(r"bool\s+process_record_user\s*\([^)]*\)\s*\{", text)
        if not m_pru:
            raise RuntimeError("Could not find process_record_user() in keymap.c")
        tail_idx = text.find("\n  return true;\n}", m_pru.end())
        if tail_idx < 0:
            raise RuntimeError("Could not locate closing switch in process_record_user()")
        close_brace = text.rfind("}", m_pru.end(), tail_idx)
        if close_brace < 0:
            raise RuntimeError("Could not locate switch closing brace in process_record_user()")
        hook_case = (
            "\n    case STOP_SONG:\n"
            "    case PLAY_SLOT_1 ... PLAY_SLOT_10:\n"
            "      return jukebox_process_record_hook(keycode, record);\n"
        )
        line_start = text.rfind("\n", 0, close_brace) + 1
        text = text[:line_start] + hook_case.lstrip("\n") + text[line_start:]

    keymap_path.write_text(text, encoding="utf-8", newline="\n")


def verify_layout(layout_dir: pathlib.Path) -> None:
    keymap = (layout_dir / "keymap.c").read_text(encoding="utf-8")
    inc_path = layout_dir / "jukebox_custom.inc"
    if not inc_path.is_file():
        raise RuntimeError(f"Missing {inc_path}")
    inc = inc_path.read_text(encoding="utf-8")
    rules = (layout_dir / "rules.mk").read_text(encoding="utf-8")
    combined = keymap + "\n" + inc

    missing = []
    for kc in CUSTOM_KEYCODES:
        if kc not in keymap:
            missing.append(f"keymap.c:{kc}")
    for sym in [
        "JUKEBOX_CMD_SLOT_READ",
        "__wrap_raw_hid_receive",
        "led_update_user",
        "jukebox_rgb_pre_check",
        "jukebox_rgb_playing_anim",
        "jukebox_rgb_layer1_leds",
        "jukebox_process_record_hook",
    ]:
        if sym not in combined:
            missing.append(sym)
    if "Wl,--wrap=raw_hid_receive" not in rules:
        missing.append("rules.mk:Wl,--wrap=raw_hid_receive")

    if missing:
        raise RuntimeError(f"Verification failed, missing: {', '.join(missing)}")


def main() -> int:
    layout = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "WAZaM")
    patch_rules_mk(layout / "rules.mk")
    patch_keymap_c(layout / "keymap.c")
    verify_layout(layout)
    print(f"OK: Applied and verified custom QMK hooks in {layout}/")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
