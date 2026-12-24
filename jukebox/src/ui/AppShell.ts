import { Effect, Schema } from "effect";
import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { initMusicJukebox } from "../modules/music-jukebox";
import { initOryxPanel, type OryxPanelHandle } from "../modules/oryx-panel";
import { initWirelessStudio } from "../modules/wireless-gif";
import { initWirelessSerial } from "../modules/wireless-serial";

const ThemeSchema = Schema.Literals(["eva02", "eva01"]);
const TabSchema = Schema.Literals(["music", "wireless", "oryx"]);

type Theme = typeof ThemeSchema.Type;
type TabKey = typeof TabSchema.Type;

const AppModel = Schema.Struct({
  theme: ThemeSchema,
  activeTab: TabSchema,
  siteBuild: Schema.String,
});

const AppMessage = UiSchema.TaggedEnum({
  ToggledTheme: {},
  SelectedTab: { tab: TabSchema },
});

let booted = false;
let oryxHandle: OryxPanelHandle | null = null;

function readInitialTheme(): Theme {
  try {
    return localStorage.getItem("ml_studio_theme") === "eva01" ? "eva01" : "eva02";
  } catch {
    return "eva02";
  }
}

function applyBodyTheme(theme: Theme): void {
  if (theme === "eva01") {
    document.body.setAttribute("data-theme", "eva01");
  } else {
    document.body.removeAttribute("data-theme");
  }
  try {
    localStorage.setItem("ml_studio_theme", theme);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

const ApplyThemeCmd = Command.make(
  "studio/ApplyTheme",
  { args: { theme: ThemeSchema } },
  ({ theme }) =>
    Effect.sync(() => {
      applyBodyTheme(theme);
      return Component.noop;
    })
);

const ActivateTabCmd = Command.make(
  "studio/ActivateTab",
  { args: { tab: TabSchema } },
  ({ tab }) =>
    Effect.sync(() => {
      if (tab === "oryx") {
        oryxHandle?.onActivate();
      }
      return Component.noop;
    })
);

const StudioBootMount = Mount.make(
  "studio/Boot",
  {},
  (_node) =>
    Effect.sync(() => {
      if (!booted) {
        booted = true;
        applyBodyTheme(readInitialTheme());
        const jukebox = initMusicJukebox();
        const wireless = initWirelessStudio();
        initWirelessSerial({ getZgifBinary: wireless.buildZgifBinary });
        oryxHandle = initOryxPanel({
          getFirmwareInfo: jukebox.getFirmwareInfo,
          rebootToBootloader: jukebox.rebootToBootloader,
        });
      }
      return Component.noop;
    })
);

type H = Html.H<typeof AppMessage.Type>;

function buildMusicTab(h: H, visible: boolean) {
  return h.div
    .attr("id", "tabMusic")
    .style({ display: visible ? "grid" : "none", gap: "14px" })
    .children(
      h.div.attr("id", "envBanner").class("banner"),

      h.div.class("grid-2").children(
        h.div.class("card").children(
          h.h2.children(
            h.span.children("01 // LOAD TRACK (", h.code.children(".mid"), ", ", h.code.children(".mp3"), ", ", h.code.children(".wav"), ")"),
            h.button.attr("id", "btnDemo").attr("type", "button").children("LOAD EVA INTRO DEMO")
          ),
          h.div.attr("id", "dropzone").class("dropzone").children(
            h.input.attr("id", "fileInput").attr("type", "file").attr("accept", ".mid,.midi,.mp3,.wav,.ogg,.m4a,.flac,.webm,audio/*").style({ display: "none" }),
            h.div.style({ fontWeight: "700", fontFamily: "var(--mono)", marginBottom: "4px" }).children("DROP .MID OR AUDIO FILE HERE // CLICK TO BROWSE"),
            h.div.attr("id", "fileSummary").class("muted").children("No file loaded yet.")
          ),
          h.div.attr("id", "audioBox").class("audio-box").children(
            h.div.style({ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }).children(
              h.strong.style({ fontSize: "0.8rem", fontFamily: "var(--mono)", color: "var(--accent-2)" }).children("AUDIO → MIDI TRANSCRIBER"),
              h.div.class("btn-row").children(
                h.button.attr("id", "btnAuditionAudio").class("sm").attr("type", "button").children("PLAY CLIP"),
                h.button.attr("id", "btnTranscribe").class("primary sm").attr("type", "button").children("TRANSCRIBE → MIDI"),
                h.button.attr("id", "btnDownloadMid").class("green sm").attr("type", "button").attr("disabled", "").children("DOWNLOAD .MID")
              )
            ),
            h.div.class("controls-grid").children(
              h.label.class("ctrl").children(
                "Engine",
                h.select.attr("id", "selAudioEngine").children(
                  h.option.attr("value", "basicPitch").children("Spotify Basic Pitch AI (Neural CDN)"),
                  h.option.attr("value", "yin").children("Offline YIN Pitch Tracker (DSP)")
                )
              ),
              h.label.class("ctrl").children(
                "Pre-Filter",
                h.select.attr("id", "selAudioFilter").children(
                  h.option.attr("value", "melody").children("Melody / Vocal Bandpass (130–2800 Hz)"),
                  h.option.attr("value", "raw").children("Full Spectrum (Raw Mono)")
                )
              ),
              h.label.class("ctrl").children(
                h.span.children("Clip Start: ", h.span.attr("id", "lblClipStart").class("val").children("0.0s")),
                h.input.attr("type", "range").attr("id", "rngClipStart").attr("min", "0").attr("max", "180").attr("step", "0.5").attr("value", "0")
              ),
              h.label.class("ctrl").children(
                h.span.children("Clip Duration: ", h.span.attr("id", "lblClipDur").class("val").children("30.0s")),
                h.input.attr("type", "range").attr("id", "rngClipDur").attr("min", "5").attr("max", "90").attr("step", "1").attr("value", "30")
              ),
              h.label.class("ctrl").children(
                h.span.children("Onset Threshold: ", h.span.attr("id", "lblOnset").class("val").children("0.45")),
                h.input.attr("type", "range").attr("id", "rngOnset").attr("min", "0.15").attr("max", "0.85").attr("step", "0.05").attr("value", "0.45")
              ),
              h.label.class("ctrl").children(
                h.span.children("Confidence: ", h.span.attr("id", "lblFrame").class("val").children("0.30")),
                h.input.attr("type", "range").attr("id", "rngFrame").attr("min", "0.15").attr("max", "0.80").attr("step", "0.05").attr("value", "0.30")
              ),
              h.label.class("ctrl").children(
                h.span.children("Min Note Length: ", h.span.attr("id", "lblMinNote").class("val").children("70 ms")),
                h.input.attr("type", "range").attr("id", "rngMinNote").attr("min", "35").attr("max", "220").attr("step", "15").attr("value", "70")
              )
            ),
            h.div.attr("id", "audioProgressWrap").class("progress-wrap").children(
              h.div.attr("id", "audioProgressBar").class("progress-bar")
            ),
            h.div.attr("id", "audioStatus").class("muted").children("Select clip window and click Transcribe.")
          ),
          h.div.style({ display: "flex", justifyContent: "space-between", alignItems: "center" }).children(
            h.strong.style({ fontSize: "0.78rem", fontFamily: "var(--mono)", color: "var(--text)" }).children("MIDI TRACKS"),
            h.label.style({ fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)", cursor: "pointer" }).children(
              h.input.attr("type", "checkbox").attr("id", "chkIncludeDrums"),
              " CH10 DRUMS"
            )
          ),
          h.div.attr("id", "trackList").class("track-list").children(
            h.div.class("muted").children("Load a MIDI or audio file to inspect tracks.")
          )
        ),

        h.div.class("card").children(
          h.h2.children("02 // BUZZER SYNTH TUNING"),
          h.div.class("controls-grid").children(
            h.label.class("ctrl").children(
              "Polyphony Mode",
              h.select.attr("id", "selPolyMode").children(
                h.option.attr("value", "skyline").children("Skyline (Highest Active Note)"),
                h.option.attr("value", "topOnset").children("Top Note Onsets Only"),
                h.option.attr("value", "arpeggio").children("Chiptune Arpeggio (45 ms)")
              )
            ),
            h.label.class("ctrl").children(
              h.span.children("Octave Shift: ", h.span.attr("id", "lblOctave").class("val").children("0")),
              h.input.attr("type", "range").attr("id", "rngOctave").attr("min", "-3").attr("max", "3").attr("step", "1").attr("value", "0")
            ),
            h.label.class("ctrl").children(
              h.span.children("Speed: ", h.span.attr("id", "lblSpeed").class("val").children("1.00x")),
              h.input.attr("type", "range").attr("id", "rngSpeed").attr("min", "0.5").attr("max", "2.0").attr("step", "0.05").attr("value", "1.0")
            ),
            h.label.class("ctrl").children(
              h.span.children("Note Gap: ", h.span.attr("id", "lblGap").class("val").children("35 ms")),
              h.input.attr("type", "range").attr("id", "rngGap").attr("min", "0").attr("max", "80").attr("step", "5").attr("value", "35")
            )
          ),
          h.div.class("check-row").children(
            h.label.children(h.input.attr("type", "checkbox").attr("id", "chkAutoOctave").attr("checked", ""), " AUTO-FIT OCTAVE (C4–C7)"),
            h.label.children(h.input.attr("type", "checkbox").attr("id", "chkLoop"), " LOOP PLAYBACK"),
            h.label.children(h.input.attr("type", "checkbox").attr("id", "chkAlsoPcAudio"), " MIRROR PC AUDIO")
          ),
          h.div.attr("id", "convStats").class("muted").children("Extracted sequence: 0 notes.")
        )
      ),

      h.div.class("card").children(
        h.h2.children(
          h.span.children("03 // TIMELINE CROPPER & PLAYBACK"),
          h.div.class("btn-row").children(
            h.span.attr("id", "cropFitBadge").class("badge").children("NO TRACK"),
            h.span.attr("id", "nowPlayingNote").class("badge").children("IDLE")
          )
        ),
        h.div.class("muted").children("Drag the Start (", h.code.children("S"), ") and End (", h.code.children("E"), ") markers on the piano roll to trim before saving to Flash."),
        h.canvas.attr("id", "roll").attr("width", "1680").attr("height", "204"),
        h.div.class("crop-panel").children(
          h.label.class("ctrl").children(
            h.span.children("Crop Start (sec)"),
            h.div.class("crop-pair").children(
              h.input.attr("type", "range").attr("id", "rngCropStart").attr("min", "0").attr("max", "10").attr("step", "0.1").attr("value", "0"),
              h.input.attr("type", "number").attr("id", "numCropStart").attr("min", "0").attr("max", "10").attr("step", "0.1").attr("value", "0")
            )
          ),
          h.label.class("ctrl").children(
            h.span.children("Crop End (sec)"),
            h.div.class("crop-pair").children(
              h.input.attr("type", "range").attr("id", "rngCropEnd").attr("min", "0").attr("max", "10").attr("step", "0.1").attr("value", "10"),
              h.input.attr("type", "number").attr("id", "numCropEnd").attr("min", "0").attr("max", "10").attr("step", "0.1").attr("value", "10")
            )
          ),
          h.div.class("ctrl").style({ justifyContent: "flex-end" }).children(
            h.span.children("Quick Crop"),
            h.div.class("btn-row").children(
              h.button.attr("id", "btnCropSetStart").class("sm").attr("type", "button").attr("disabled", "").children("START = PLAYHEAD"),
              h.button.attr("id", "btnCropSetEnd").class("sm").attr("type", "button").attr("disabled", "").children("END = PLAYHEAD"),
              h.button.attr("id", "btnCropFitSlot").class("sm amber").attr("type", "button").attr("disabled", "").children("FIT SLOT (252)"),
              h.button.attr("id", "btnCropReset").class("sm").attr("type", "button").attr("disabled", "").children("FULL")
            )
          )
        ),
        h.div.class("status-bar").children(
          h.span.attr("id", "timeReadout").children("Crop: 0:00.0 → 0:00.0 (0.0s)"),
          h.span.attr("id", "modeReadout").children("READY")
        ),
        h.div.class("btn-row").children(
          h.button.attr("id", "btnPcPlay").attr("type", "button").attr("disabled", "").children("PC PREVIEW"),
          h.button.attr("id", "btnUsbUpload").class("green").attr("type", "button").attr("disabled", "").children("UPLOAD RAM (≤512)"),
          h.button.attr("id", "btnUsbStream").class("primary").attr("type", "button").attr("disabled", "").children("LIVE STREAM"),
          h.button.attr("id", "btnStop").class("danger").attr("type", "button").attr("disabled", "").children("STOP ALL"),
          h.button.attr("id", "btnDownloadCroppedMid").attr("type", "button").attr("disabled", "").children("EXPORT .MID"),
          h.label.style({ marginLeft: "auto", display: "flex", alignItems: "center", gap: "6px", fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
            "VOL",
            h.input.attr("type", "range").attr("id", "rngVolume").attr("min", "0").attr("max", "0.4").attr("step", "0.02").attr("value", "0.12").style({ width: "100px" })
          )
        )
      ),

      h.div.class("card").children(
        h.h2.children(
          h.span.children("04 // PERSISTENT FLASH SLOTS (MO(1) + 1..0)"),
          h.div.class("btn-row").children(
            h.label.style({ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.74rem", color: "var(--muted)" }).children(
              "TAG",
              h.input.attr("type", "text").attr("id", "txtSlotTag").attr("value", "custom").attr("maxlength", "7").style({ width: "92px", padding: "3px 6px" })
            ),
            h.button.attr("id", "btnExportSlots").class("sm").attr("type", "button").attr("disabled", "").children("BACKUP JSON"),
            h.button.attr("id", "btnImportSlots").class("sm").attr("type", "button").attr("disabled", "").children("RESTORE JSON"),
            h.input.attr("type", "file").attr("id", "slotsImportInput").attr("accept", ".json,application/json").style({ display: "none" }),
            h.span.attr("id", "flashInfoBadge").class("badge").children("STOP: MO(1)+BSPC")
          )
        ),
        h.div.attr("id", "swapBanner").class("swap-hint").children(
          h.span.attr("id", "swapBannerText").children("Select a destination slot to swap."),
          h.button.attr("id", "btnCancelSwap").class("sm").attr("type", "button").children("CANCEL")
        ),
        h.div.attr("id", "slotsGrid").class("slots-grid")
      ),

      h.details.class("card").children(
        h.summary.children(
          h.span.children("05 // QMK ", h.code.children("SONG(...)"), " C EXPORTER"),
          h.span.class("badge").children("EXPAND")
        ),
        h.div.class("btn-row").style({ marginBottom: "10px" }).children(
          h.label.style({ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
            "ARRAY NAME",
            h.input.attr("type", "text").attr("id", "txtSongName").attr("value", "custom_midi_song").style({ width: "170px" })
          ),
          h.label.style({ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
            "MAX NOTES",
            h.input.attr("type", "number").attr("id", "numMaxNotes").attr("min", "16").attr("max", "512").attr("step", "16").attr("value", "512").style({ width: "76px" })
          ),
          h.button.attr("id", "btnCopyC").attr("type", "button").attr("disabled", "").children("COPY C"),
          h.button.attr("id", "btnDownloadH").attr("type", "button").attr("disabled", "").children("DOWNLOAD .H")
        ),
        h.textarea.attr("id", "cOutput").attr("readonly", "").attr("spellcheck", "false").attr("placeholder", "// Load a track to generate QMK SONG(...) C code.")
      )
    );
}

function buildWirelessTab(h: H, visible: boolean) {
  return h.div
    .attr("id", "tabWireless")
    .style({ display: visible ? "grid" : "none", gap: "14px" })
    .children(
      h.div.class("wireless-workspace").children(
        h.div.class("wireless-col").children(
          h.div.class("card").children(
            h.h2.children(
              h.span.children("01 // LOAD GIF OR IMAGE"),
              h.span.attr("id", "gifMetaBadge").class("badge").children("NO FILE")
            ),
            h.div.attr("id", "gifDropzone").class("dropzone").children(
              h.input.attr("id", "gifFileInput").attr("type", "file").attr("accept", ".gif,.png,.jpg,.jpeg,.webp,image/*").style({ display: "none" }),
              h.div.style({ fontWeight: "700", fontFamily: "var(--mono)", marginBottom: "4px" }).children("DROP ANIMATED .GIF OR .PNG HERE // CLICK TO BROWSE"),
              h.div.class("muted").children("Decodes all frames in-browser into lossless 8-bit RGB565 indexed headers.")
            ),
            h.div.class("controls-grid").children(
              h.label.class("ctrl").children(
                h.span.children("Host Crop Y: ", h.span.attr("id", "lblHostCropY").class("val").children("4%")),
                h.input.attr("id", "rngHostCropY").attr("type", "range").attr("min", "0").attr("max", "100").attr("value", "4")
              ),
              h.label.class("ctrl").children(
                h.span.children("Dongle Crop Y: ", h.span.attr("id", "lblDongleCropY").class("val").children("0%")),
                h.input.attr("id", "rngDongleCropY").attr("type", "range").attr("min", "0").attr("max", "100").attr("value", "0")
              ),
              h.label.class("ctrl").children(
                h.span.children("Frame Delay: ", h.span.attr("id", "lblGifDelay").class("val").children("80ms")),
                h.input.attr("id", "rngGifDelay").attr("type", "range").attr("min", "40").attr("max", "250").attr("step", "10").attr("value", "80")
              ),
              h.label.class("ctrl").children(
                h.span.children("Max Frames: ", h.span.attr("id", "lblGifMaxFrames").class("val").children("22")),
                h.input.attr("id", "rngGifMaxFrames").attr("type", "range").attr("min", "1").attr("max", "100").attr("value", "22")
              )
            ),
            h.div.class("btn-row").children(
              h.button.attr("id", "btnGifPlayPause").attr("type", "button").attr("disabled", "").children("PAUSE PREVIEW"),
              h.button.attr("id", "btnPreviewHostRot").attr("type", "button").children("HOST PREVIEW: 0°"),
              h.button.attr("id", "btnPreviewDongleFlip").attr("type", "button").children("DONGLE PREVIEW: 0°"),
              h.button.attr("id", "btnDlHostH").class("sm").attr("type", "button").attr("disabled", "").children("HOST .H"),
              h.button.attr("id", "btnDlDongleH").class("sm").attr("type", "button").attr("disabled", "").children("DONGLE .H")
            )
          ),

          h.div.class("card").children(
            h.h2.children(
              h.span.children("02 // LIVE DUAL-LCD PREVIEW"),
              h.span.attr("id", "gifSizeBadge").class("badge").children("STANDBY")
            ),
            h.div.class("preview-stage").children(
              h.div.class("lcd-bezel").children(
                h.span.class("muted").style({ fontFamily: "var(--mono)" }).children("HOST ST7789 (240×240)"),
                h.canvas.attr("id", "cvsHostPreview").attr("width", "240").attr("height", "240").class("lcd-host-canvas")
              ),
              h.div.class("lcd-bezel").children(
                h.span.class("muted").style({ fontFamily: "var(--mono)" }).children("DONGLE ST7735 (80×160)"),
                h.canvas.attr("id", "cvsDonglePreview").attr("width", "80").attr("height", "160").class("lcd-dongle-canvas")
              )
            )
          )
        ),

        h.div.class("wireless-col").children(
          h.div.class("card").style({ height: "100%" }).children(
            h.h2.children(
              h.span.children("03 // WEB SERIAL CONTROL"),
              h.div.class("btn-row").children(
                h.span.attr("id", "serialStatusBadge").class("badge warn").children("SERIAL: OFF"),
                h.button.attr("id", "btnSerialAutoPair").class("green sm").attr("type", "button").children("AUTO-PAIR & ENCRYPT"),
                h.button.attr("id", "btnSerialUploadBothGifs").class("green sm").attr("type", "button").children("UPLOAD GIF TO BOTH"),
                h.button.attr("id", "btnSerialConnect").class("primary sm").attr("type", "button").children("CONNECT SERIAL"),
                h.button.attr("id", "btnSerialDisconnect").class("sm").attr("type", "button").attr("disabled", "").children("DISCONNECT")
              )
            ),
            h.div.attr("id", "serialInfoReadout").class("muted").style({ fontFamily: "var(--mono)" }).children("Connect Host (CH340K UART) or Dongle (Moonlander CDC) at 115200 baud — no recompile needed."),
            h.div.class("controls-grid").children(
              h.label.class("ctrl").children(
                h.span.children("Paired Peer MAC"),
                h.div.class("crop-pair").children(
                  h.input.attr("id", "txtSerialPeerMac").attr("type", "text").attr("placeholder", "30:ED:A0:05:73:38").attr("maxlength", "17").style({ flex: "1", minWidth: "0" }),
                  h.button.attr("id", "btnSerialSetPeer").class("sm").attr("type", "button").attr("disabled", "").children("SAVE MAC")
                )
              ),
              h.label.class("ctrl").children(
                h.span.children("Auto-Eco Timeout (sec, 0=off)"),
                h.div.class("crop-pair").children(
                  h.input.attr("id", "numSerialAutoEco").attr("type", "number").attr("min", "0").attr("max", "3600").attr("step", "30").attr("value", "300"),
                  h.button.attr("id", "btnSerialSetAutoEco").class("sm").attr("type", "button").attr("disabled", "").children("SAVE TIMER")
                )
              ),
              h.label.class("ctrl").style({ gridColumn: "1 / -1" }).children(
                h.span.children("ESP-NOW AES-128 Key (32 hex chars, blank = auto-generate)"),
                h.div.class("crop-pair").children(
                  h.input.attr("id", "txtSerialAesKey").attr("type", "text").attr("placeholder", "32 hex chars (leave empty to generate)").attr("maxlength", "32").style({ flex: "1", minWidth: "0" }),
                  h.button.attr("id", "btnSerialSetKey").class("sm amber").attr("type", "button").attr("disabled", "").children("SAVE KEY"),
                  h.button.attr("id", "btnSerialDisableEnc").class("sm").attr("type", "button").attr("disabled", "").children("DISABLE ENC")
                )
              )
            ),
            h.div.class("btn-row").children(
              h.button.attr("id", "btnSerialInfo").class("sm").attr("type", "button").attr("disabled", "").children("REFRESH INFO"),
              h.button.attr("id", "btnSerialUploadHostGif").class("green sm").attr("type", "button").attr("disabled", "").children("UPLOAD GIF (HOST)"),
              h.button.attr("id", "btnSerialUploadDongleGif").class("green sm").attr("type", "button").attr("disabled", "").children("UPLOAD GIF (DONGLE)"),
              h.button.attr("id", "btnSerialClearGif").class("sm").attr("type", "button").attr("disabled", "").children("RESET BUILT-IN GIF"),
              h.button.attr("id", "btnSerialClearBonds").class("amber sm").attr("type", "button").attr("disabled", "").children("CLEAR BLE BONDS"),
              h.button.attr("id", "btnSerialToggleBios").class("amber sm").attr("type", "button").attr("disabled", "").children("TOGGLE BIOS MODE"),
              h.button.attr("id", "btnSerialBootloader").class("amber sm").attr("type", "button").attr("disabled", "").children("DONGLE BOOTLOADER"),
              h.button.attr("id", "btnSerialReboot").class("danger sm").attr("type", "button").attr("disabled", "").children("REBOOT")
            ),
            h.div.attr("id", "serialProgressWrap").class("progress-wrap").style({ display: "none" }).children(
              h.div.attr("id", "serialProgressBar").class("progress-bar")
            ),
            h.pre.attr("id", "serialLog").class("serial-log").children("Web Serial ready (Chrome / Edge).")
          )
        )
      ),

      h.details.class("card").children(
        h.summary.children(
          h.span.children("WIRELESS HOTKEYS & POWER REFERENCE"),
          h.span.class("badge").children("EXPAND")
        ),
        h.table.class("hotkey-table").children(
          h.thead.children(h.tr.children(h.th.children("Shortcut"), h.th.children("Function"))),
          h.tbody.children(
            h.tr.children(h.td.children(h.code.children("Scroll Lock + 0")), h.td.children("Switch to ", h.strong.children("2.4GHz ESP-NOW"))),
            h.tr.children(h.td.children(h.code.children("Scroll Lock + 1 / 2 / 3")), h.td.children("Switch to ", h.strong.children("BLE Slot 1 / 2 / 3"))),
            h.tr.children(h.td.children(h.code.children("Scroll Lock + H")), h.td.children("Rotate ", h.strong.children("Host"), " LCD +90° (0/90/180/270°)")),
            h.tr.children(h.td.children(h.code.children("Scroll Lock + D")), h.td.children("Flip ", h.strong.children("Dongle"), " LCD 180° remotely")),
            h.tr.children(h.td.children(h.code.children("Scroll Lock + B")), h.td.children("Toggle Dongle ", h.strong.children("BIOS Boot Keyboard"), " mode (no CDC)")),
            h.tr.children(h.td.children(h.code.children("Scroll Lock + E")), h.td.children("Toggle ", h.strong.children("Eco Mode"), " (Host LCD + Moonlander RGB)")),
            h.tr.children(h.td.children(h.code.children("Scroll Lock + Backspace")), h.td.children(h.strong.children("Clear BLE Bonds"), " & re-advertise (BLE mode)")),
            h.tr.children(h.td.children(h.code.children("Auto-Eco Idle")), h.td.children("Sleeps LCD/RGB after timeout (NVS via Web Serial; wakes on input)")),
            h.tr.children(h.td.children(h.code.children("MENU button")), h.td.children("Cycle 2.4GHz → BLE 1 → BLE 2 → BLE 3"))
          )
        )
      )
    );
}

function buildOryxTab(h: H, visible: boolean) {
  return h.div
    .attr("id", "tabOryx")
    .style({ display: visible ? "grid" : "none", gap: "14px" })
    .children(
      h.div.class("card").children(
        h.h2.children(
          h.span.children("01 // ORYX LAYOUT (", h.code.children("WAZaM"), ") & CUSTOM QMK PIPELINE"),
          h.div.class("btn-row").children(
            h.span.attr("id", "oryxRevBadge").class("badge").children("ORYX: --"),
            h.span.attr("id", "qmkRevBadge").class("badge").children("QMK: --"),
            h.span.attr("id", "oryxRunBadge").class("badge").children("CHECKING...")
          )
        ),
        h.div.class("btn-row").children(
          h.button.attr("id", "btnTriggerOryxBuild").class("primary").attr("type", "button").children("1. BUILD FIRMWARE"),
          h.button.attr("id", "btnFetchAndFlashDfu").class("green").attr("type", "button").children("2. FLASH KEYBOARD (DFU)"),
          h.button.attr("id", "btnRefreshOryxRuns").class("sm").attr("type", "button").children("REFRESH"),
          h.label.style({ marginLeft: "auto", display: "flex", alignItems: "center", gap: "6px", fontSize: "0.74rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
            "ZOOM ",
            h.span.attr("id", "lblOryxZoom").style({ color: "var(--accent-2)", fontWeight: "700" }).children("85%"),
            h.input.attr("id", "rngOryxZoom").attr("type", "range").attr("min", "55").attr("max", "100").attr("step", "5").attr("value", "85").style({ width: "100px" })
          )
        ),
        h.details.style({ marginTop: "4px" }).children(
          h.summary.style({ fontSize: "0.74rem", fontFamily: "var(--mono)", color: "var(--muted)", cursor: "pointer" }).children("ADVANCED / MANUAL OPTIONS"),
          h.div.class("btn-row").style({ marginTop: "8px" }).children(
            h.button.attr("id", "btnFlashDfuFile").class("amber sm").attr("type", "button").children("FLASH LOCAL .BIN"),
            h.input.attr("id", "dfuFileInput").attr("type", "file").attr("accept", ".bin").style({ display: "none" }),
            h.button.attr("id", "btnDownloadAndKeymapp").class("sm").attr("type", "button").children("DOWNLOAD & OPEN KEYMAPP"),
            h.a.attr("id", "lnkOryxActions").attr("href", "https://github.com/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml").attr("target", "_blank").attr("rel", "noopener").style({ textDecoration: "none" }).children(
              h.button.class("sm").attr("type", "button").children("GITHUB ACTIONS")
            ),
            h.a.attr("href", "https://configure.zsa.io/moonlander/layouts/WAZaM/latest").attr("target", "_blank").attr("rel", "noopener").style({ textDecoration: "none" }).children(
              h.button.class("sm").attr("type", "button").children("OPEN ORYX TAB")
            )
          ),
          h.label.class("ctrl").style({ marginTop: "8px", maxWidth: "420px" }).children(
            h.span.children("Optional GitHub PAT (actions:read) for direct CI .bin fetch on Pages"),
            h.input.attr("id", "txtGhToken").attr("type", "text").attr("placeholder", "github_pat_... (stored in localStorage)").attr("autocomplete", "off")
          )
        ),
        h.div.attr("id", "dfuProgressWrap").class("progress-wrap").style({ display: "none" }).children(
          h.div.attr("id", "dfuProgressBar").class("progress-bar")
        ),
        h.div.attr("id", "oryxBuildStatus").class("muted").style({ fontFamily: "var(--mono)" }).children("Edit in Oryx below, save/compile, then run 1. Build Firmware → 2. Flash Keyboard (DFU) preserving Jukebox slots."),
        h.div.attr("id", "oryxFrameWrap").class("oryx-frame-wrap").children(
          h.iframe
            .attr("id", "oryxIframe")
            .attr("data-src", "https://configure.zsa.io/moonlander/layouts/WAZaM/latest")
            .attr("title", "ZSA Oryx Layout WAZaM")
            .attr("allow", "hid; usb; clipboard-read; clipboard-write")
        )
      )
    );
}

export const AppShell = Html.component({
  name: "MoonlanderStudioApp",
  model: AppModel,
  message: AppMessage,
}).make({
  init: () => ({
    theme: readInitialTheme(),
    activeTab: "music" as TabKey,
    siteBuild: typeof __SITE_BUILD__ === "string" ? __SITE_BUILD__ : "DEV",
  }),

  update: ($, message) =>
    AppMessage.match(message, {
      ToggledTheme: () => {
        const next: Theme = $.model.theme === "eva02" ? "eva01" : "eva02";
        return $.set({ ...$.model, theme: next }).run(ApplyThemeCmd.make({ theme: next }));
      },
      SelectedTab: ({ tab }) =>
        $.set({ ...$.model, activeTab: tab }).run(ActivateTabCmd.make({ tab })),
    }),

  view: (h, model) => {
    const isEva01 = model.theme === "eva01";
    return h.div
      .class("container")
      .onMount(StudioBootMount())
      .children(
        h.header.class("nerv-header").children(
          h.div.children(
            h.h1.class("brand-title").children(
              h.span.attr("id", "brandUnit").class("brand-unit").children(isEva01 ? "EVA-01" : "EVA-02"),
              h.span.children("// MOONLANDER CONSOLE"),
              h.span.attr("id", "themeBadge").class("badge").children(isEva01 ? "PATTERN: VIOLET" : "PATTERN: RED"),
              h.span
                .attr("id", "siteBuildBadge")
                .class("badge build")
                .attr("title", `GitHub Pages deployment build ${model.siteBuild} (Bun + TypeScript 7 + Effect UI)`)
                .children(`WEB: ${model.siteBuild}`)
            ),
            h.div.class("brand-sub").children("MAGI SUBSYSTEM: AUDIO JUKEBOX // WIRELESS DUAL-LCD // ORYX LAYOUT // EFFECT UI + TS7")
          ),
          h.div.class("btn-row").children(
            h.button
              .attr("id", "btnToggleTheme")
              .attr("type", "button")
              .on("click", AppMessage.ToggledTheme())
              .children(isEva01 ? "UNIT-01 // SHINJI" : "UNIT-02 // ASUKA"),
            h.span.attr("id", "hidStatus").class("badge warn").children("KEYBOARD: DISCONNECTED"),
            h.button.attr("id", "btnConnect").class("primary").attr("type", "button").children("CONNECT WEB-HID")
          )
        ),

        h.nav.class("nav-tabs").attr("role", "tablist").children(
          h.button
            .attr("id", "btnTabMusic")
            .class("nav-tab", model.activeTab === "music" && "active")
            .attr("type", "button")
            .on("click", AppMessage.SelectedTab({ tab: "music" }))
            .children("01 // MUSIC JUKEBOX"),
          h.button
            .attr("id", "btnTabWireless")
            .class("nav-tab", model.activeTab === "wireless" && "active")
            .attr("type", "button")
            .on("click", AppMessage.SelectedTab({ tab: "wireless" }))
            .children("02 // WIRELESS & GIF"),
          h.button
            .attr("id", "btnTabOryx")
            .class("nav-tab", model.activeTab === "oryx" && "active")
            .attr("type", "button")
            .on("click", AppMessage.SelectedTab({ tab: "oryx" }))
            .children("03 // ORYX & QMK BUILD")
        ),

        buildMusicTab(h, model.activeTab === "music"),
        buildWirelessTab(h, model.activeTab === "wireless"),
        buildOryxTab(h, model.activeTab === "oryx")
      );
  },
});
