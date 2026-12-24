// Effect + effect/ui Moonlander MIDI / Audio Jukebox studio
import { Context, Effect, Layer, Queue, Schema, Stream } from "effect";
import { Command, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlFiles, HtmlSubscription } from "effect/ui/html";
import {
  AudioSynthService,
  buildEvangelionDemoMidiBuffer,
  buildFullMonophonicTimeline,
  countQmkEntries,
  cropTimelineEvents,
  encodeNotesToSmfBuffer,
  extractNotesFromTranscription,
  findEndMsForMaxQmkNotes,
  formatTime,
  generateQmkCCode,
  midiToDisplayName,
  parseMidiFile,
  slotKeyLabel,
  timelineToQmkNotes,
  transcribeAudioEffect,
  type CachedTranscription,
  type CroppedTimeline,
  type FullTimeline,
  type ParsedMidi,
  type QmkResult,
} from "./midi-audio";
import { HidStateSchema, MoonlanderHidService, initialHidState, type HidState } from "./moonlander-hid";

// --- Non-serializable session buffers kept in an Effect service so Model stays pure Schema data ---
export interface JukeboxSessionState {
  currentMidi: ParsedMidi | null;
  selectedTracks: Set<number>;
  fullTimeline: FullTimeline;
  croppedTimeline: CroppedTimeline;
  currentQmk: QmkResult;
  slotQmk: QmkResult;
  totalCroppedQmkEntries: number;
  decodedAudioBuffer: AudioBuffer | null;
  audioFilename: string;
  cachedTranscription: CachedTranscription | null;
  lastTranscribedSmf: ArrayBuffer | null;
  loadedFilename: string;
}

export interface JukeboxSessionShape {
  readonly state: JukeboxSessionState;
  readonly drawPianoRoll: (
    canvas: HTMLCanvasElement,
    cropStartMs: number,
    cropEndMs: number,
    playheadFullMs: number
  ) => void;
  readonly recompute: (opts: {
    readonly includeDrums: boolean;
    readonly polyMode: "skyline" | "topOnset" | "arpeggio";
    readonly manualOctave: number;
    readonly autoOctave: boolean;
    readonly speedMult: number;
    readonly repeatGapMs: number;
    readonly maxNotes: number;
    readonly songName: string;
    readonly slotMaxNotes: number;
    readonly cropStartMs: number;
    readonly cropEndMs: number;
    readonly resetCropToFull: boolean;
  }) => {
    readonly cropStartMs: number;
    readonly cropEndMs: number;
    readonly totalDurationMs: number;
    readonly croppedEntries: number;
    readonly cCode: string;
    readonly convStats: string;
    readonly cropFitText: string;
    readonly cropFitClass: string;
  };
  readonly applyCrop: (opts: {
    readonly cropStartMs: number;
    readonly cropEndMs: number;
    readonly maxNotes: number;
    readonly songName: string;
    readonly slotMaxNotes: number;
  }) => {
    readonly croppedEntries: number;
    readonly cCode: string;
    readonly cropFitText: string;
    readonly cropFitClass: string;
  };
}

export class JukeboxSessionStore extends Context.Service<JukeboxSessionStore, JukeboxSessionShape>()(
  "studio/JukeboxSessionStore"
) {}

const EMPTY_FULL: FullTimeline = { events: [], totalMs: 0, effectiveOctaveShift: 0, baseBpm: 120 };
const EMPTY_CROPPED: CroppedTimeline = { events: [], durationMs: 0 };
const EMPTY_QMK: QmkResult = { bpm: 120, notes: [], truncated: false };

export const JukeboxSessionLive = Layer.sync(JukeboxSessionStore, () => {
  const state: JukeboxSessionState = {
    currentMidi: null,
    selectedTracks: new Set<number>(),
    fullTimeline: EMPTY_FULL,
    croppedTimeline: EMPTY_CROPPED,
    currentQmk: EMPTY_QMK,
    slotQmk: EMPTY_QMK,
    totalCroppedQmkEntries: 0,
    decodedAudioBuffer: null,
    audioFilename: "",
    cachedTranscription: null,
    lastTranscribedSmf: null,
    loadedFilename: "",
  };

  function computeFitBadge(slotMaxNotes: number): { cropFitText: string; cropFitClass: string } {
    if (!state.fullTimeline.events.length) return { cropFitText: "NO TRACK", cropFitClass: "badge" };
    const n = state.totalCroppedQmkEntries;
    if (n <= slotMaxNotes) return { cropFitText: `FITS SLOT (${n}/${slotMaxNotes})`, cropFitClass: "badge ok" };
    if (n <= 512) return { cropFitText: `RAM OK / SLOT TRIMS (${n}/${slotMaxNotes})`, cropFitClass: "badge warn" };
    return { cropFitText: `LONG (${n} > 512)`, cropFitClass: "badge warn" };
  }

  const shape: JukeboxSessionShape = {
    state,

    drawPianoRoll: (canvas, cropStartMs, cropEndMs, playheadFullMs) => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      const cs = getComputedStyle(document.body);
      const colAccent = cs.getPropertyValue("--accent").trim() || "#d91e2a";
      const colAccent2 = cs.getPropertyValue("--accent-2").trim() || "#ff8c00";
      const colGreen = cs.getPropertyValue("--green").trim() || "#39d353";
      const colBorder = cs.getPropertyValue("--border").trim() || "#3b1b24";

      ctx.strokeStyle = colBorder;
      ctx.lineWidth = 1;
      for (let y = 26; y < h; y += 26) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      if (!state.fullTimeline.events.length || state.fullTimeline.totalMs <= 0) {
        ctx.fillStyle = "rgba(195,180,175,0.65)";
        ctx.font = "13px 'JetBrains Mono', Consolas, monospace";
        ctx.textAlign = "center";
        ctx.fillText("Load a .mid / .mp3 / .wav or click 'LOAD EVA INTRO DEMO' to visualize and crop notes", w / 2, h / 2 + 4);
        ctx.textAlign = "left";
        return;
      }

      const notes = state.fullTimeline.events.filter((e) => !e.isRest);
      let minP = 127;
      let maxP = 0;
      for (const n of notes) {
        if (n.midi < minP) minP = n.midi;
        if (n.midi > maxP) maxP = n.midi;
      }
      if (maxP - minP < 12) {
        minP = Math.max(0, minP - 6);
        maxP = Math.min(127, maxP + 6);
      }
      const pSpan = Math.max(1, maxP - minP);
      const tSpan = Math.max(100, state.fullTimeline.totalMs);
      const sx = Math.max(0, Math.min(w, (cropStartMs / tSpan) * w));
      const ex = Math.max(0, Math.min(w, (cropEndMs / tSpan) * w));

      for (const ev of state.fullTimeline.events) {
        if (ev.isRest) continue;
        const x = (ev.startMs / tSpan) * w;
        const nw = Math.max(2, (ev.durationMs / tSpan) * w);
        const y = h - 18 - ((ev.midi - minP) / pSpan) * (h - 36);
        const inCrop = ev.startMs + ev.durationMs > cropStartMs && ev.startMs < cropEndMs;
        const isPlay = playheadFullMs > 0 && playheadFullMs >= ev.startMs && playheadFullMs <= ev.startMs + ev.durationMs;
        ctx.fillStyle = isPlay ? colAccent2 : inCrop ? colGreen : "rgba(180,150,160,0.22)";
        ctx.fillRect(x, y - 3, nw, 6);
      }

      ctx.fillStyle = "rgba(0,0,0,0.52)";
      if (sx > 0) ctx.fillRect(0, 0, sx, h);
      if (ex < w) ctx.fillRect(ex, 0, w - ex, h);

      ctx.fillStyle = colAccent2;
      ctx.fillRect(sx - 1.5, 0, 3, h);
      ctx.fillRect(Math.max(0, sx - 12), 0, 24, 18);
      ctx.fillStyle = "#080608";
      ctx.font = "bold 11px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.fillText("S", Math.max(0, Math.min(w - 12, sx)), 13);

      ctx.fillStyle = colAccent;
      ctx.fillRect(ex - 1.5, 0, 3, h);
      ctx.fillRect(Math.max(0, ex - 12), h - 18, 24, 18);
      ctx.fillStyle = "#ffffff";
      ctx.fillText("E", Math.max(12, Math.min(w - 12, ex)), h - 5);
      ctx.textAlign = "left";

      if (playheadFullMs > 0 && playheadFullMs <= tSpan) {
        const px = (playheadFullMs / tSpan) * w;
        ctx.fillStyle = "#fff";
        ctx.fillRect(px - 1, 0, 2, h);
      }
    },

    applyCrop: ({ cropStartMs, cropEndMs, maxNotes, songName, slotMaxNotes }) => {
      state.croppedTimeline = cropTimelineEvents(state.fullTimeline.events, cropStartMs, cropEndMs);
      state.totalCroppedQmkEntries = countQmkEntries(state.croppedTimeline.events, state.fullTimeline.baseBpm);
      state.currentQmk = timelineToQmkNotes(state.croppedTimeline.events, state.fullTimeline.baseBpm, maxNotes);
      state.slotQmk = timelineToQmkNotes(state.croppedTimeline.events, state.fullTimeline.baseBpm, slotMaxNotes);
      const cCode = generateQmkCCode(state.currentQmk, songName);
      const fit = computeFitBadge(slotMaxNotes);
      return {
        croppedEntries: state.totalCroppedQmkEntries,
        cCode,
        ...fit,
      };
    },

    recompute: (opts) => {
      if (!state.currentMidi) {
        state.fullTimeline = EMPTY_FULL;
        state.croppedTimeline = EMPTY_CROPPED;
        state.currentQmk = EMPTY_QMK;
        state.slotQmk = EMPTY_QMK;
        state.totalCroppedQmkEntries = 0;
        return {
          cropStartMs: 0,
          cropEndMs: 0,
          totalDurationMs: 0,
          croppedEntries: 0,
          cCode: "",
          convStats: "Extracted sequence: 0 notes.",
          cropFitText: "NO TRACK",
          cropFitClass: "badge",
        };
      }

      state.fullTimeline = buildFullMonophonicTimeline(state.currentMidi, state.selectedTracks, {
        includeDrums: opts.includeDrums,
        polyMode: opts.polyMode,
        manualOctave: opts.manualOctave,
        autoOctave: opts.autoOctave,
        speedMult: opts.speedMult,
        repeatGapMs: opts.repeatGapMs,
      });

      const totalMs = state.fullTimeline.totalMs;
      const startMs = opts.resetCropToFull ? 0 : Math.max(0, Math.min(opts.cropStartMs, Math.max(0, totalMs - 100)));
      const endMs = opts.resetCropToFull ? totalMs : Math.max(startMs + 100, Math.min(opts.cropEndMs || totalMs, totalMs));
      const applied = shape.applyCrop({
        cropStartMs: startMs,
        cropEndMs: endMs,
        maxNotes: opts.maxNotes,
        songName: opts.songName,
        slotMaxNotes: opts.slotMaxNotes,
      });
      const noteOnly = state.fullTimeline.events.filter((e) => !e.isRest).length;
      return {
        cropStartMs: startMs,
        cropEndMs: endMs,
        totalDurationMs: totalMs,
        croppedEntries: applied.croppedEntries,
        cCode: applied.cCode,
        convStats: `Extracted ${noteOnly} notes across ${formatTime(totalMs)} (${state.fullTimeline.baseBpm} BPM, shift ${state.fullTimeline.effectiveOctaveShift >= 0 ? "+" : ""}${state.fullTimeline.effectiveOctaveShift} oct).`,
        cropFitText: applied.cropFitText,
        cropFitClass: applied.cropFitClass,
      };
    },
  };

  return shape;
});

// --- Schemas ---
const TrackItemSchema = Schema.Struct({
  index: Schema.Number,
  name: Schema.String,
  instrument: Schema.String,
  isDrums: Schema.Boolean,
  noteCount: Schema.Number,
  minPitch: Schema.Number,
  maxPitch: Schema.Number,
  selected: Schema.Boolean,
});

const JukeboxProps = Schema.Struct({
  visible: Schema.Boolean,
});

const JukeboxModel = Schema.Struct({
  envBanner: Schema.String,
  fileSummary: Schema.String,
  dragOver: Schema.Boolean,
  audioVisible: Schema.Boolean,
  audioEngine: Schema.Literals(["basicPitch", "yin"]),
  audioFilter: Schema.Literals(["melody", "raw"]),
  clipStartSec: Schema.Number,
  clipDurSec: Schema.Number,
  clipMaxSec: Schema.Number,
  onset: Schema.Number,
  frame: Schema.Number,
  minLen: Schema.Number,
  transcribing: Schema.Boolean,
  audioProgressPct: Schema.Number,
  audioStatus: Schema.String,
  canDownloadMid: Schema.Boolean,
  tracks: Schema.Array(TrackItemSchema),
  includeDrums: Schema.Boolean,
  polyMode: Schema.Literals(["skyline", "topOnset", "arpeggio"]),
  octaveShift: Schema.Number,
  speedMult: Schema.Number,
  gapMs: Schema.Number,
  autoOctave: Schema.Boolean,
  loop: Schema.Boolean,
  alsoPcAudio: Schema.Boolean,
  volume: Schema.Number,
  convStats: Schema.String,
  cropStartMs: Schema.Number,
  cropEndMs: Schema.Number,
  totalDurationMs: Schema.Number,
  playheadFullMs: Schema.Number,
  rollVersion: Schema.Number,
  cropFitText: Schema.String,
  cropFitClass: Schema.String,
  nowPlayingText: Schema.String,
  nowPlayingClass: Schema.String,
  playbackMode: Schema.Literals(["idle", "pc", "usbStream", "usbBuffer"]),
  modeReadout: Schema.String,
  croppedEntries: Schema.Number,
  slotTag: Schema.String,
  swapSourceSlot: Schema.Number,
  slotsBusy: Schema.Boolean,
  songName: Schema.String,
  maxNotes: Schema.Number,
  cCode: Schema.String,
  hid: HidStateSchema,
});

type JModel = typeof JukeboxModel.Type;

const JukeboxMessage = UiSchema.TaggedEnum({
  HidUpdated: { hid: HidStateSchema },
  ClickedDemo: {},
  ClickedDropzone: {},
  FilesSelected: { files: Schema.Array(Schema.instanceOf(File)) },
  DragState: { over: Schema.Boolean },
  MidiLoaded: {
    filename: Schema.String,
    summary: Schema.String,
    tracks: Schema.Array(TrackItemSchema),
    keepAudio: Schema.Boolean,
    songName: Schema.String,
    slotTag: Schema.String,
    cropStartMs: Schema.Number,
    cropEndMs: Schema.Number,
    totalDurationMs: Schema.Number,
    croppedEntries: Schema.Number,
    cCode: Schema.String,
    convStats: Schema.String,
    cropFitText: Schema.String,
    cropFitClass: Schema.String,
  },
  AudioLoaded: {
    filename: Schema.String,
    summary: Schema.String,
    clipMaxSec: Schema.Number,
    clipDurSec: Schema.Number,
  },
  AudioStatus: { pct: Schema.Number, text: Schema.String },
  AudioTranscriptionDone: { canDownloadMid: Schema.Boolean },
  AudioTranscriptionFailed: { message: Schema.String },
  LoadFailed: { message: Schema.String },
  AudioEngineChanged: { value: Schema.String },
  AudioFilterChanged: { value: Schema.String },
  ClipStartChanged: { value: Schema.String },
  ClipDurChanged: { value: Schema.String },
  OnsetChanged: { value: Schema.String },
  FrameChanged: { value: Schema.String },
  MinLenChanged: { value: Schema.String },
  ClickedAudition: {},
  ClickedTranscribe: {},
  ClickedDownloadMid: {},
  ToggledTrack: { index: Schema.Number },
  ToggledDrums: { checked: Schema.Boolean },
  PolyModeChanged: { value: Schema.String },
  OctaveChanged: { value: Schema.String },
  SpeedChanged: { value: Schema.String },
  GapChanged: { value: Schema.String },
  ToggledAutoOctave: { checked: Schema.Boolean },
  ToggledLoop: { checked: Schema.Boolean },
  ToggledAlsoPc: { checked: Schema.Boolean },
  VolumeChanged: { value: Schema.String },
  CropStartChanged: { value: Schema.String },
  CropEndChanged: { value: Schema.String },
  RollDragged: { kind: Schema.Literals(["start", "end"]), fullMs: Schema.Number },
  ClickedCropSetStart: {},
  ClickedCropSetEnd: {},
  ClickedCropFitSlot: {},
  ClickedCropReset: {},
  ClickedPcPlay: {},
  ClickedUsbUpload: {},
  ClickedUsbStream: {},
  ClickedStop: {},
  ClickedExportCroppedMid: {},
  PlaybackTick: { playheadFullMs: Schema.Number, noteLabel: Schema.String, badgeClass: Schema.String },
  PlaybackEnded: { modeReadout: Schema.String },
  SlotTagChanged: { value: Schema.String },
  ClickedSlotSave: { slotIdx: Schema.Number },
  ClickedSlotPlay: { slotIdx: Schema.Number },
  ClickedSlotSwap: { slotIdx: Schema.Number },
  DroppedSlotSwap: { fromSlot: Schema.Number, toSlot: Schema.Number },
  ClickedCancelSwap: {},
  ClickedSlotClear: { slotIdx: Schema.Number },
  ClickedExportSlots: {},
  ClickedImportSlots: {},
  SlotsImportPicked: { files: Schema.Array(Schema.instanceOf(File)) },
  SlotsBusyChanged: { busy: Schema.Boolean, modeReadout: Schema.String },
  SongNameChanged: { value: Schema.String },
  MaxNotesChanged: { value: Schema.String },
  ClickedCopyC: {},
  ClickedDownloadH: {},
  StatusUpdated: { text: Schema.String },
  SpacePressed: {},
});

function recomputeArgs(m: JModel, resetCropToFull = false) {
  return {
    includeDrums: m.includeDrums,
    polyMode: m.polyMode,
    manualOctave: m.octaveShift,
    autoOctave: m.autoOctave,
    speedMult: m.speedMult,
    repeatGapMs: m.gapMs,
    maxNotes: m.maxNotes,
    songName: m.songName,
    slotMaxNotes: m.hid.slotMaxNotes || 252,
    cropStartMs: m.cropStartMs,
    cropEndMs: m.cropEndMs,
    resetCropToFull,
  };
}

function buildTrackItems(parsed: ParsedMidi, selected: ReadonlySet<number>) {
  return parsed.tracks.map((tr) => ({
    index: tr.index,
    name: tr.name,
    instrument: tr.instrument,
    isDrums: tr.isDrums,
    noteCount: tr.notes.length,
    minPitch: tr.minPitch,
    maxPitch: tr.maxPitch,
    selected: selected.has(tr.index),
  }));
}

function sanitizeIdent(filename: string): string {
  return filename.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase().slice(0, 24) || "custom_song";
}

function sanitizeTag(filename: string): string {
  return filename.replace(/\.[^.]+$/, "").replace(/[^\x20-\x7e]/g, "").slice(0, 7) || "custom";
}

function loadMidiIntoStore(
  store: JukeboxSessionShape,
  buffer: ArrayBuffer,
  filename: string,
  keepAudio: boolean,
  model: JModel
): typeof JukeboxMessage.Type {
  const parsed = parseMidiFile(buffer);
  store.state.currentMidi = parsed;
  store.state.loadedFilename = filename;
  const best = [...parsed.tracks].sort((a, b) => b.melodyScore - a.melodyScore)[0];
  store.state.selectedTracks = new Set(best ? [best.index] : []);
  const songName = sanitizeIdent(filename);
  const slotTag = sanitizeTag(filename);
  const res = store.recompute({
    ...recomputeArgs({ ...model, songName }, true),
  });
  return JukeboxMessage.MidiLoaded({
    filename,
    summary: `${filename} — ${parsed.tracks.length} track(s), ${parsed.initialBpm} BPM, ${formatTime(parsed.totalDurationMs)}`,
    tracks: buildTrackItems(parsed, store.state.selectedTracks),
    keepAudio,
    songName,
    slotTag,
    ...res,
  });
}

// --- Commands ---
class LoadDemoCmd extends Command.Service<LoadDemoCmd>()("jukebox/LoadDemo", {
  args: { modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ modelSnapshot }) =>
        Effect.try({
          try: () => loadMidiIntoStore(store, buildEvangelionDemoMidiBuffer(), "eva_intro_demo.mid", false, modelSnapshot),
          catch: (err) => JukeboxMessage.LoadFailed({ message: err instanceof Error ? err.message : String(err) }),
        }).pipe(Effect.match({ onSuccess: (m) => m, onFailure: (m) => m }));
    })
  );
}

class LoadFileCmd extends Command.Service<LoadFileCmd>()("jukebox/LoadFile", {
  args: { file: Schema.instanceOf(File), modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      const synth = yield* AudioSynthService;
      return ({ file, modelSnapshot }) =>
        Effect.gen(function* () {
          const buf = yield* Effect.tryPromise({
            try: () => file.arrayBuffer(),
            catch: (err) => (err instanceof Error ? err.message : "Failed to read file"),
          });
          const lower = file.name.toLowerCase();
          if (lower.endsWith(".mid") || lower.endsWith(".midi")) {
            store.state.decodedAudioBuffer = null;
            store.state.cachedTranscription = null;
            store.state.lastTranscribedSmf = null;
            return loadMidiIntoStore(store, buf, file.name, false, modelSnapshot);
          }
          const decoded = yield* synth.decodeAudio(buf).pipe(Effect.mapError((e) => e.message));
          store.state.decodedAudioBuffer = decoded;
          store.state.audioFilename = file.name;
          store.state.cachedTranscription = null;
          store.state.lastTranscribedSmf = null;
          const clipMaxSec = Math.max(5, Math.ceil(decoded.duration));
          const clipDurSec = Math.min(30, clipMaxSec);
          return JukeboxMessage.AudioLoaded({
            filename: file.name,
            summary: `${file.name} — Audio ${decoded.duration.toFixed(1)}s (${decoded.sampleRate} Hz). Choose window & click TRANSCRIBE → MIDI.`,
            clipMaxSec,
            clipDurSec,
          });
        }).pipe(
          Effect.catch((message: string) => Effect.succeed(JukeboxMessage.LoadFailed({ message })))
        );
    })
  );
}

class AuditionCmd extends Command.Service<AuditionCmd>()("jukebox/Audition", {
  args: { startSec: Schema.Number, durSec: Schema.Number, volume: Schema.Number },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      const synth = yield* AudioSynthService;
      return ({ startSec, durSec, volume }) => {
        const buf = store.state.decodedAudioBuffer;
        if (!buf) return Effect.void;
        return synth.auditionClip(buf, startSec, durSec, volume);
      };
    })
  );
}

class TranscribeCmd extends Command.Service<TranscribeCmd>()("jukebox/Transcribe", {
  args: { modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      const synth = yield* AudioSynthService;
      return ({ modelSnapshot }) =>
        Stream.callback<typeof JukeboxMessage.Type>((queue) =>
          Effect.gen(function* () {
            const buf = store.state.decodedAudioBuffer;
            if (!buf) {
              Queue.offerUnsafe(queue, JukeboxMessage.AudioTranscriptionFailed({ message: "Load an audio file first." }));
              Queue.endUnsafe(queue);
              return;
            }
            yield* synth.stopAudition();
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                const cached = yield* transcribeAudioEffect(
                  buf,
                  store.state.audioFilename || "audio.wav",
                  {
                    engine: modelSnapshot.audioEngine,
                    filterMode: modelSnapshot.audioFilter,
                    startSec: modelSnapshot.clipStartSec,
                    durSec: modelSnapshot.clipDurSec,
                  },
                  (pct, text) => {
                    Queue.offerUnsafe(queue, JukeboxMessage.AudioStatus({ pct, text }));
                  }
                );
                store.state.cachedTranscription = cached;
                const notes = yield* extractNotesFromTranscription(
                  cached,
                  modelSnapshot.onset,
                  modelSnapshot.frame,
                  modelSnapshot.minLen
                );
                if (!notes.length) {
                  throw new Error("No notes detected — try lowering Onset/Confidence or changing Pre-Filter.");
                }
                const smf = encodeNotesToSmfBuffer(notes, 120, cached.filename, 80);
                store.state.lastTranscribedSmf = smf;
                const midiMsg = loadMidiIntoStore(store, smf, cached.filename + ".mid", true, modelSnapshot);
                Queue.offerUnsafe(queue, midiMsg);
                Queue.offerUnsafe(queue, JukeboxMessage.AudioStatus({ pct: 100, text: `Transcribed ${notes.length} notes (${cached.engine}). Ready to crop & save!` }));
                Queue.offerUnsafe(queue, JukeboxMessage.AudioTranscriptionDone({ canDownloadMid: true }));
                Queue.endUnsafe(queue);
              }).pipe(
                Effect.catch((err) =>
                  Effect.sync(() => {
                    Queue.offerUnsafe(
                      queue,
                      JukeboxMessage.AudioTranscriptionFailed({
                        message: err instanceof Error ? err.message : String(err),
                      })
                    );
                    Queue.endUnsafe(queue);
                  })
                )
              )
            );
          })
        );
    })
  );
}

class ReextractAudioCmd extends Command.Service<ReextractAudioCmd>()("jukebox/ReextractAudio", {
  args: { modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ modelSnapshot }) => {
        const cached = store.state.cachedTranscription;
        if (!cached) return Effect.succeed(JukeboxMessage.StatusUpdated({ text: modelSnapshot.modeReadout }));
        return extractNotesFromTranscription(cached, modelSnapshot.onset, modelSnapshot.frame, modelSnapshot.minLen).pipe(
          Effect.map((notes) => {
            if (!notes.length) return JukeboxMessage.AudioStatus({ pct: 100, text: "0 notes at current thresholds." });
            const smf = encodeNotesToSmfBuffer(notes, 120, cached.filename, 80);
            store.state.lastTranscribedSmf = smf;
            return loadMidiIntoStore(store, smf, cached.filename + ".mid", true, modelSnapshot);
          }),
          Effect.catch(() => Effect.succeed(JukeboxMessage.AudioStatus({ pct: 0, text: "Re-extraction failed." })))
        );
      };
    })
  );
}

class RecomputeCmd extends Command.Service<RecomputeCmd>()("jukebox/Recompute", {
  args: { modelSnapshot: JukeboxModel, resetCrop: Schema.Boolean },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ modelSnapshot, resetCrop }) =>
        Effect.sync(() => {
          const res = store.recompute(recomputeArgs(modelSnapshot, resetCrop));
          return JukeboxMessage.MidiLoaded({
            filename: store.state.loadedFilename,
            summary: modelSnapshot.fileSummary,
            tracks: store.state.currentMidi ? buildTrackItems(store.state.currentMidi, store.state.selectedTracks) : [],
            keepAudio: modelSnapshot.audioVisible,
            songName: modelSnapshot.songName,
            slotTag: modelSnapshot.slotTag,
            ...res,
          });
        });
    })
  );
}

class ApplyCropCmd extends Command.Service<ApplyCropCmd>()("jukebox/ApplyCrop", {
  args: { modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ modelSnapshot }) =>
        Effect.sync(() => {
          const res = store.applyCrop({
            cropStartMs: modelSnapshot.cropStartMs,
            cropEndMs: modelSnapshot.cropEndMs,
            maxNotes: modelSnapshot.maxNotes,
            songName: modelSnapshot.songName,
            slotMaxNotes: modelSnapshot.hid.slotMaxNotes || 252,
          });
          return JukeboxMessage.MidiLoaded({
            filename: store.state.loadedFilename,
            summary: modelSnapshot.fileSummary,
            tracks: store.state.currentMidi ? buildTrackItems(store.state.currentMidi, store.state.selectedTracks) : [],
            keepAudio: modelSnapshot.audioVisible,
            songName: modelSnapshot.songName,
            slotTag: modelSnapshot.slotTag,
            cropStartMs: modelSnapshot.cropStartMs,
            cropEndMs: modelSnapshot.cropEndMs,
            totalDurationMs: modelSnapshot.totalDurationMs,
            croppedEntries: res.croppedEntries,
            cCode: res.cCode,
            convStats: modelSnapshot.convStats,
            cropFitText: res.cropFitText,
            cropFitClass: res.cropFitClass,
          });
        });
    })
  );
}

class ToggleTrackCmd extends Command.Service<ToggleTrackCmd>()("jukebox/ToggleTrack", {
  args: { index: Schema.Number, modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ index, modelSnapshot }) =>
        Effect.sync(() => {
          if (store.state.selectedTracks.has(index)) store.state.selectedTracks.delete(index);
          else store.state.selectedTracks.add(index);
          const res = store.recompute(recomputeArgs(modelSnapshot, false));
          return JukeboxMessage.MidiLoaded({
            filename: store.state.loadedFilename,
            summary: modelSnapshot.fileSummary,
            tracks: store.state.currentMidi ? buildTrackItems(store.state.currentMidi, store.state.selectedTracks) : [],
            keepAudio: modelSnapshot.audioVisible,
            songName: modelSnapshot.songName,
            slotTag: modelSnapshot.slotTag,
            ...res,
          });
        });
    })
  );
}

class FitSlotCmd extends Command.Service<FitSlotCmd>()("jukebox/FitSlot", {
  args: { modelSnapshot: JukeboxModel },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ modelSnapshot }) =>
        Effect.sync(() => {
          const slotMax = modelSnapshot.hid.slotMaxNotes || 252;
          const endMs = Math.min(
            store.state.fullTimeline.totalMs,
            findEndMsForMaxQmkNotes(store.state.fullTimeline.events, modelSnapshot.cropStartMs, store.state.fullTimeline.baseBpm, slotMax)
          );
          const res = store.applyCrop({
            cropStartMs: modelSnapshot.cropStartMs,
            cropEndMs: endMs,
            maxNotes: modelSnapshot.maxNotes,
            songName: modelSnapshot.songName,
            slotMaxNotes: slotMax,
          });
          return JukeboxMessage.MidiLoaded({
            filename: store.state.loadedFilename,
            summary: modelSnapshot.fileSummary,
            tracks: store.state.currentMidi ? buildTrackItems(store.state.currentMidi, store.state.selectedTracks) : [],
            keepAudio: modelSnapshot.audioVisible,
            songName: modelSnapshot.songName,
            slotTag: modelSnapshot.slotTag,
            cropStartMs: modelSnapshot.cropStartMs,
            cropEndMs: endMs,
            totalDurationMs: modelSnapshot.totalDurationMs,
            croppedEntries: res.croppedEntries,
            cCode: res.cCode,
            convStats: modelSnapshot.convStats,
            cropFitText: res.cropFitText,
            cropFitClass: res.cropFitClass,
          });
        });
    })
  );
}

class PlaybackStreamCmd extends Command.Service<PlaybackStreamCmd>()("jukebox/Playback", {
  args: {
    mode: Schema.Literals(["pc", "usbStream"]),
    loop: Schema.Boolean,
    alsoPc: Schema.Boolean,
    volume: Schema.Number,
    cropStartMs: Schema.Number,
  },
  success: JukeboxMessage,
  stream: true,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      const synth = yield* AudioSynthService;
      const hid = yield* MoonlanderHidService;
      return ({ mode, loop, alsoPc, volume, cropStartMs }) =>
        Stream.callback<typeof JukeboxMessage.Type>((queue) =>
          Effect.gen(function* () {
            const events = store.state.croppedTimeline.events;
            if (!events.length) {
              Queue.offerUnsafe(queue, JukeboxMessage.PlaybackEnded({ modeReadout: "No notes in crop window." }));
              Queue.endUnsafe(queue);
              return;
            }
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* () {
                yield* synth.stopPcTone();
                if (mode === "usbStream") yield* hid.stopPlayback();
              })
            );
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                do {
                  for (const ev of events) {
                    const playheadFullMs = ev.origStartMs ?? cropStartMs + ev.startMs;
                    const label = ev.isRest ? "REST" : `${midiToDisplayName(ev.midi)} (${Math.round(ev.freq)} Hz)`;
                    Queue.offerUnsafe(
                      queue,
                      JukeboxMessage.PlaybackTick({
                        playheadFullMs,
                        noteLabel: label,
                        badgeClass: ev.isRest ? "badge" : "badge ok",
                      })
                    );
                    if (!ev.isRest) {
                      if (mode === "pc" || alsoPc) yield* synth.playPcTone(ev.freq, ev.durationMs, volume);
                      if (mode === "usbStream") yield* hid.sendTone(Math.round(ev.freq * 10), Math.round(ev.durationMs));
                    } else if (mode === "usbStream") {
                      yield* hid.stopPlayback();
                    }
                    yield* Effect.sleep(`${Math.max(12, Math.round(ev.durationMs))} millis`);
                  }
                } while (loop);
                Queue.offerUnsafe(queue, JukeboxMessage.PlaybackEnded({ modeReadout: "Playback finished." }));
                Queue.endUnsafe(queue);
              })
            );
          })
        );
    })
  );
}

class StopAllCmd extends Command.Service<StopAllCmd>()("jukebox/StopAll", {
  args: {},
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const synth = yield* AudioSynthService;
      const hid = yield* MoonlanderHidService;
      return () =>
        Effect.gen(function* () {
          yield* synth.stopPcTone();
          yield* synth.stopAudition();
          yield* hid.stopPlayback();
          return JukeboxMessage.PlaybackEnded({ modeReadout: "Stopped." });
        });
    })
  );
}

class HidActionCmd extends Command.Service<HidActionCmd>()("jukebox/HidAction", {
  args: {
    action: Schema.Literals(["uploadRam", "saveSlot", "playSlot", "clearSlot", "swapSlots"]),
    slotA: Schema.Number,
    slotB: Schema.Number,
    loop: Schema.Boolean,
    tag: Schema.String,
  },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      const hid = yield* MoonlanderHidService;
      return ({ action, slotA, slotB, loop, tag }) => {
        const eff = (() => {
          switch (action) {
            case "uploadRam":
              return hid
                .uploadAndPlayRam(store.state.currentQmk.notes, store.state.currentQmk.bpm, loop)
                .pipe(Effect.as("Playing cropped melody from Moonlander RAM."));
            case "saveSlot":
              return hid
                .saveSlot(slotA, store.state.slotQmk.notes, store.state.slotQmk.bpm, loop, tag)
                .pipe(Effect.as(`Saving to Slot ${slotA + 1} (MO(1) + ${slotKeyLabel(slotA)})...`));
            case "playSlot":
              return hid
                .playSlot(slotA)
                .pipe(Effect.as(`Playing saved Slot ${slotA + 1} (MO(1) + ${slotKeyLabel(slotA)}).`));
            case "clearSlot":
              return hid.clearSlot(slotA).pipe(Effect.as(`Clearing Slot ${slotA + 1}...`));
            case "swapSlots":
              return hid
                .swapSlots(slotA, slotB)
                .pipe(Effect.as(`Swapping Slot ${slotA + 1} ↔ Slot ${slotB + 1} in Flash...`));
          }
        })();
        return eff.pipe(
          Effect.match({
            onSuccess: (text) => JukeboxMessage.StatusUpdated({ text }),
            onFailure: (err) => JukeboxMessage.StatusUpdated({ text: `USB error: ${err.message}` }),
          })
        );
      };
    })
  );
}

class ExportSlotsCmd extends Command.Service<ExportSlotsCmd>()("jukebox/ExportSlots", {
  args: {},
  success: JukeboxMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hid = yield* MoonlanderHidService;
      return () =>
        Stream.callback<typeof JukeboxMessage.Type>((queue) =>
          Effect.gen(function* () {
            Queue.offerUnsafe(queue, JukeboxMessage.SlotsBusyChanged({ busy: true, modeReadout: "Exporting Flash slots..." }));
            yield* Effect.forkScoped(
              hid.exportAllSlotsJson().pipe(
                Effect.flatMap((res) =>
                  HtmlFiles.download(new File([res.json], res.filename, { type: "application/json;charset=utf-8" })).pipe(
                    Effect.as(res)
                  )
                ),
                Effect.match({
                  onSuccess: (res) => {
                    Queue.offerUnsafe(
                      queue,
                      JukeboxMessage.SlotsBusyChanged({
                        busy: false,
                        modeReadout: `Exported ${res.count} slot(s) (${res.totalNotes} notes total) to ${res.filename}.`,
                      })
                    );
                    Queue.endUnsafe(queue);
                  },
                  onFailure: (err) => {
                    Queue.offerUnsafe(queue, JukeboxMessage.SlotsBusyChanged({ busy: false, modeReadout: `Export failed: ${err.message}` }));
                    Queue.endUnsafe(queue);
                  },
                })
              )
            );
          })
        );
    })
  );
}

class ImportSlotsCmd extends Command.Service<ImportSlotsCmd>()("jukebox/ImportSlots", {
  args: { file: Schema.instanceOf(File) },
  success: JukeboxMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hid = yield* MoonlanderHidService;
      return ({ file }) =>
        Stream.callback<typeof JukeboxMessage.Type>((queue) =>
          Effect.gen(function* () {
            Queue.offerUnsafe(queue, JukeboxMessage.SlotsBusyChanged({ busy: true, modeReadout: "Restoring slots to Moonlander Flash..." }));
            yield* Effect.forkScoped(
              Effect.tryPromise({
                try: () => file.text(),
                catch: () => "Could not read backup JSON file.",
              }).pipe(
                Effect.flatMap((text) => hid.importSlotsJson(text).pipe(Effect.mapError((e) => e.message))),
                Effect.match({
                  onSuccess: (res) => {
                    const msg =
                      res.total === 0
                        ? "Restore cancelled."
                        : res.failed.length
                          ? `Restored ${res.okCount}/${res.total} slot(s); failed on: ${res.failed.join(", ")}.`
                          : `Restored ${res.okCount} slot(s) to Moonlander Flash!`;
                    Queue.offerUnsafe(queue, JukeboxMessage.SlotsBusyChanged({ busy: false, modeReadout: msg }));
                    Queue.endUnsafe(queue);
                  },
                  onFailure: (err) => {
                    Queue.offerUnsafe(queue, JukeboxMessage.SlotsBusyChanged({ busy: false, modeReadout: `Import failed: ${err}` }));
                    Queue.endUnsafe(queue);
                  },
                })
              )
            );
          })
        );
    })
  );
}

class DownloadFileCmd extends Command.Service<DownloadFileCmd>()("jukebox/DownloadFile", {
  args: { kind: Schema.Literals(["transcribedMid", "croppedMid", "headerC"]), name: Schema.String },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* JukeboxSessionStore;
      return ({ kind, name }) => {
        if (kind === "transcribedMid") {
          const buf = store.state.lastTranscribedSmf;
          if (!buf) return Effect.succeed(JukeboxMessage.StatusUpdated({ text: "No transcribed MIDI yet." }));
          const fn = `${sanitizeIdent(name)}.mid`;
          return HtmlFiles.download(new File([buf], fn, { type: "audio/midi" })).pipe(
            Effect.as(JukeboxMessage.StatusUpdated({ text: `Downloaded ${fn}.` }))
          );
        }
        if (kind === "croppedMid") {
          const notes = store.state.croppedTimeline.events
            .filter((e) => !e.isRest)
            .map((e) => ({ startSec: e.startMs / 1000, durationSec: e.durationMs / 1000, midi: e.midi, amplitude: 0.85 }));
          if (!notes.length) return Effect.succeed(JukeboxMessage.StatusUpdated({ text: "Nothing to export." }));
          const buf = encodeNotesToSmfBuffer(notes, store.state.fullTimeline.baseBpm, name, 80);
          const fn = `${sanitizeIdent(name)}_crop.mid`;
          return HtmlFiles.download(new File([buf], fn, { type: "audio/midi" })).pipe(
            Effect.as(JukeboxMessage.StatusUpdated({ text: `Exported ${fn}.` }))
          );
        }
        const text = generateQmkCCode(store.state.currentQmk, name);
        const fn = `${sanitizeIdent(name)}.h`;
        return HtmlFiles.download(new File([text], fn, { type: "text/plain;charset=utf-8" })).pipe(
          Effect.as(JukeboxMessage.StatusUpdated({ text: `Downloaded ${fn}.` }))
        );
      };
    })
  );
}

class CopyCCmd extends Command.Service<CopyCCmd>()("jukebox/CopyC", {
  args: { text: Schema.String },
  success: JukeboxMessage,
}) {
  static readonly layer = this.toLayer(({ text }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(text),
      catch: () => "Clipboard write blocked",
    }).pipe(
      Effect.match({
        onSuccess: () => JukeboxMessage.StatusUpdated({ text: "Copied QMK SONG(...) C code to clipboard!" }),
        onFailure: (m) => JukeboxMessage.StatusUpdated({ text: m }),
      })
    )
  );
}

// --- Piano Roll Interactive Mount ---
const RollArgs = Schema.Struct({
  cropStartMs: Schema.Number,
  cropEndMs: Schema.Number,
  totalDurationMs: Schema.Number,
  playheadFullMs: Schema.Number,
  rollVersion: Schema.Number,
});

const PianoRollMount = Mount.makeStream(
  "jukebox/PianoRoll",
  { args: RollArgs },
  (canvas: HTMLCanvasElement, initialArgs, changes) =>
    Stream.unwrap(
      Effect.map(JukeboxSessionStore, (store) =>
        Stream.callback<{ readonly kind: "start" | "end"; readonly fullMs: number }>((queue) =>
          Effect.gen(function* () {
            let current = initialArgs;
            let dragMode: "start" | "end" | null = null;

            yield* Effect.forkScoped(
              Stream.runForEach(changes, (a) =>
                Effect.sync(() => {
                  current = a;
                  store.drawPianoRoll(canvas, a.cropStartMs, a.cropEndMs, a.playheadFullMs);
                })
              )
            );

            const toMs = (clientX: number) => {
              const rect = canvas.getBoundingClientRect();
              const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
              return (x / Math.max(1, rect.width)) * Math.max(100, current.totalDurationMs);
            };

            const onDown = (e: PointerEvent) => {
              if (!current.totalDurationMs) return;
              const ms = toMs(e.clientX);
              const distS = Math.abs(ms - current.cropStartMs);
              const distE = Math.abs(ms - current.cropEndMs);
              dragMode = distS <= distE ? "start" : "end";
              canvas.setPointerCapture?.(e.pointerId);
              Queue.offerUnsafe(queue, { kind: dragMode, fullMs: ms });
            };
            const onMove = (e: PointerEvent) => {
              if (!dragMode) return;
              Queue.offerUnsafe(queue, { kind: dragMode, fullMs: toMs(e.clientX) });
            };
            const onUp = () => {
              dragMode = null;
            };

            canvas.addEventListener("pointerdown", onDown);
            canvas.addEventListener("pointermove", onMove);
            canvas.addEventListener("pointerup", onUp);
            canvas.addEventListener("pointercancel", onUp);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                canvas.removeEventListener("pointerdown", onDown);
                canvas.removeEventListener("pointermove", onMove);
                canvas.removeEventListener("pointerup", onUp);
                canvas.removeEventListener("pointercancel", onUp);
              })
            );
          })
        )
      )
    )
);

class HidStateSub extends Context.Service<HidStateSub, { readonly stream: Stream.Stream<HidState> }>()(
  "jukebox/HidStateSub"
) {}

const HidStateSubLive = Layer.effect(
  HidStateSub,
  Effect.gen(function* () {
    const hid = yield* MoonlanderHidService;
    return { stream: hid.stateStream };
  })
);

function detectEnvBanner(): string {
  if (typeof window === "undefined") return "";
  if (location.protocol === "file:") return "⚠️ WebHID requires HTTP/HTTPS (open GitHub Pages or jukebox.cmd).";
  if (!navigator.hid) return "⚠️ WebHID not available — use Chrome or Edge to connect Moonlander (PC preview & exporter still work).";
  return "";
}

// --- Component ---
export const MusicJukeboxTab = Html.component({
  name: "MusicJukeboxTab",
  props: JukeboxProps,
  model: JukeboxModel,
  message: JukeboxMessage,
}).make({
  init: () => ({
    envBanner: detectEnvBanner(),
    fileSummary: "No file loaded yet.",
    dragOver: false,
    audioVisible: false,
    audioEngine: "basicPitch" as const,
    audioFilter: "melody" as const,
    clipStartSec: 0,
    clipDurSec: 30,
    clipMaxSec: 180,
    onset: 0.45,
    frame: 0.3,
    minLen: 70,
    transcribing: false,
    audioProgressPct: 0,
    audioStatus: "Select clip window and click Transcribe.",
    canDownloadMid: false,
    tracks: [],
    includeDrums: false,
    polyMode: "skyline" as const,
    octaveShift: 0,
    speedMult: 1.0,
    gapMs: 35,
    autoOctave: true,
    loop: false,
    alsoPcAudio: false,
    volume: 0.12,
    convStats: "Extracted sequence: 0 notes.",
    cropStartMs: 0,
    cropEndMs: 0,
    totalDurationMs: 0,
    playheadFullMs: 0,
    rollVersion: 0,
    cropFitText: "NO TRACK",
    cropFitClass: "badge",
    nowPlayingText: "IDLE",
    nowPlayingClass: "badge",
    playbackMode: "idle" as const,
    modeReadout: "READY",
    croppedEntries: 0,
    slotTag: "custom",
    swapSourceSlot: -1,
    slotsBusy: false,
    songName: "custom_midi_song",
    maxNotes: 512,
    cCode: "",
    hid: initialHidState,
  }),

  subscriptions: () => [
    Subscription.make("jukebox-hid", [], () =>
      Stream.unwrap(
        Effect.map(HidStateSub, (s) => s.stream.pipe(Stream.map((hid) => JukeboxMessage.HidUpdated({ hid }))))
      )
    ),
    HtmlSubscription.onDocument("keydown", ({ code }) =>
      code === "Space" ? JukeboxMessage.SpacePressed() : undefined
    ),
  ],

  update: ($, message) => {
    const recompute = (next: JModel, resetCrop = false) =>
      $.set(next).run(RecomputeCmd.make({ modelSnapshot: next, resetCrop }));
    const applyCrop = (next: JModel) => $.set(next).run(ApplyCropCmd.make({ modelSnapshot: next }));

    return JukeboxMessage.match(message, {
      HidUpdated: ({ hid }) => ({
        ...$.model,
        hid,
        modeReadout: hid.lastMessage && hid.lastMessage !== $.model.hid.lastMessage ? hid.lastMessage : $.model.modeReadout,
      }),
      ClickedDemo: () => $.run(LoadDemoCmd.make({ modelSnapshot: $.model })),
      ClickedDropzone: () =>
        $.run(
          HtmlFiles.pick(({ files }) => JukeboxMessage.FilesSelected({ files }), {
            accept: [".mid", ".midi", ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".webm", "audio/*"],
          })
        ),
      FilesSelected: ({ files }) => {
        const file = files[0];
        if (!file) return $.model;
        return $.set({ ...$.model, dragOver: false }).run(LoadFileCmd.make({ file, modelSnapshot: $.model }));
      },
      DragState: ({ over }) => ({ ...$.model, dragOver: over }),
      MidiLoaded: (p) => ({
        ...$.model,
        fileSummary: p.summary,
        tracks: p.tracks,
        audioVisible: p.keepAudio,
        songName: p.songName,
        slotTag: p.slotTag,
        cropStartMs: p.cropStartMs,
        cropEndMs: p.cropEndMs,
        totalDurationMs: p.totalDurationMs,
        croppedEntries: p.croppedEntries,
        cCode: p.cCode,
        convStats: p.convStats,
        cropFitText: p.cropFitText,
        cropFitClass: p.cropFitClass,
        rollVersion: $.model.rollVersion + 1,
      }),
      AudioLoaded: ({ summary, clipMaxSec, clipDurSec }) => ({
        ...$.model,
        fileSummary: summary,
        audioVisible: true,
        clipMaxSec,
        clipStartSec: 0,
        clipDurSec,
        canDownloadMid: false,
        audioProgressPct: 0,
        audioStatus: "Select clip window and click TRANSCRIBE → MIDI.",
      }),
      AudioStatus: ({ pct, text }) => ({ ...$.model, audioProgressPct: pct, audioStatus: text }),
      AudioTranscriptionDone: ({ canDownloadMid }) => ({ ...$.model, transcribing: false, canDownloadMid }),
      AudioTranscriptionFailed: ({ message: msg }) => ({ ...$.model, transcribing: false, audioStatus: `ERROR: ${msg}` }),
      LoadFailed: ({ message: msg }) => ({ ...$.model, modeReadout: `Load error: ${msg}` }),
      AudioEngineChanged: ({ value }) => ({
        ...$.model,
        audioEngine: (value === "yin" ? "yin" : "basicPitch") as "basicPitch" | "yin",
      }),
      AudioFilterChanged: ({ value }) => ({
        ...$.model,
        audioFilter: (value === "raw" ? "raw" : "melody") as "melody" | "raw",
      }),
      ClipStartChanged: ({ value }) => ({ ...$.model, clipStartSec: parseFloat(value) || 0 }),
      ClipDurChanged: ({ value }) => ({ ...$.model, clipDurSec: parseFloat(value) || 30 }),
      OnsetChanged: ({ value }) => {
        const next = { ...$.model, onset: parseFloat(value) || 0.45 };
        return $.set(next).run(ReextractAudioCmd.make({ modelSnapshot: next }));
      },
      FrameChanged: ({ value }) => {
        const next = { ...$.model, frame: parseFloat(value) || 0.3 };
        return $.set(next).run(ReextractAudioCmd.make({ modelSnapshot: next }));
      },
      MinLenChanged: ({ value }) => {
        const next = { ...$.model, minLen: parseInt(value, 10) || 70 };
        return $.set(next).run(ReextractAudioCmd.make({ modelSnapshot: next }));
      },
      ClickedAudition: () =>
        $.run(AuditionCmd.make({ startSec: $.model.clipStartSec, durSec: $.model.clipDurSec, volume: $.model.volume })),
      ClickedTranscribe: () =>
        $.set({ ...$.model, transcribing: true, audioProgressPct: 4, audioStatus: "Starting transcription..." }).run(
          TranscribeCmd.make({ modelSnapshot: $.model })
        ),
      ClickedDownloadMid: () => $.run(DownloadFileCmd.make({ kind: "transcribedMid", name: $.model.songName })),
      ToggledTrack: ({ index }) => $.run(ToggleTrackCmd.make({ index, modelSnapshot: $.model })),
      ToggledDrums: ({ checked }) => recompute({ ...$.model, includeDrums: checked }),
      PolyModeChanged: ({ value }) =>
        recompute({
          ...$.model,
          polyMode: (value === "topOnset" || value === "arpeggio" ? value : "skyline") as
            | "skyline"
            | "topOnset"
            | "arpeggio",
        }),
      OctaveChanged: ({ value }) => recompute({ ...$.model, octaveShift: parseInt(value, 10) || 0 }),
      SpeedChanged: ({ value }) => recompute({ ...$.model, speedMult: parseFloat(value) || 1.0 }),
      GapChanged: ({ value }) => recompute({ ...$.model, gapMs: parseInt(value, 10) || 0 }),
      ToggledAutoOctave: ({ checked }) => recompute({ ...$.model, autoOctave: checked }),
      ToggledLoop: ({ checked }) => ({ ...$.model, loop: checked }),
      ToggledAlsoPc: ({ checked }) => ({ ...$.model, alsoPcAudio: checked }),
      VolumeChanged: ({ value }) => ({ ...$.model, volume: parseFloat(value) || 0.12 }),
      CropStartChanged: ({ value }) => {
        const ms = Math.max(0, Math.min($.model.cropEndMs - 100, (parseFloat(value) || 0) * 1000));
        return applyCrop({ ...$.model, cropStartMs: ms });
      },
      CropEndChanged: ({ value }) => {
        const ms = Math.max($.model.cropStartMs + 100, Math.min($.model.totalDurationMs, (parseFloat(value) || 0) * 1000));
        return applyCrop({ ...$.model, cropEndMs: ms });
      },
      RollDragged: ({ kind, fullMs }) => {
        if (kind === "start") {
          const ms = Math.max(0, Math.min($.model.cropEndMs - 100, fullMs));
          return applyCrop({ ...$.model, cropStartMs: ms });
        }
        const ms = Math.max($.model.cropStartMs + 100, Math.min($.model.totalDurationMs, fullMs));
        return applyCrop({ ...$.model, cropEndMs: ms });
      },
      ClickedCropSetStart: () => {
        const ms = Math.max(0, Math.min($.model.cropEndMs - 100, $.model.playheadFullMs));
        return applyCrop({ ...$.model, cropStartMs: ms });
      },
      ClickedCropSetEnd: () => {
        const ms = Math.max($.model.cropStartMs + 100, Math.min($.model.totalDurationMs, $.model.playheadFullMs));
        return applyCrop({ ...$.model, cropEndMs: ms });
      },
      ClickedCropFitSlot: () => $.run(FitSlotCmd.make({ modelSnapshot: $.model })),
      ClickedCropReset: () => applyCrop({ ...$.model, cropStartMs: 0, cropEndMs: $.model.totalDurationMs }),
      ClickedPcPlay: () =>
        $.set({ ...$.model, playbackMode: "pc", modeReadout: "Playing PC square-wave preview..." }).run(
          PlaybackStreamCmd.make({
            mode: "pc",
            loop: $.model.loop,
            alsoPc: true,
            volume: $.model.volume,
            cropStartMs: $.model.cropStartMs,
          })
        ),
      ClickedUsbUpload: () =>
        $.set({ ...$.model, playbackMode: "usbBuffer", modeReadout: "Uploading cropped notes to Moonlander SRAM..." }).run(
          HidActionCmd.make({ action: "uploadRam", slotA: 0, slotB: 0, loop: $.model.loop, tag: $.model.slotTag })
        ),
      ClickedUsbStream: () =>
        $.set({ ...$.model, playbackMode: "usbStream", modeReadout: "Streaming live notes to Moonlander..." }).run(
          PlaybackStreamCmd.make({
            mode: "usbStream",
            loop: $.model.loop,
            alsoPc: $.model.alsoPcAudio,
            volume: $.model.volume,
            cropStartMs: $.model.cropStartMs,
          })
        ),
      ClickedStop: () =>
        $.set({ ...$.model, playbackMode: "idle", nowPlayingText: "IDLE", nowPlayingClass: "badge" })
          .run(Command.interrupt(PlaybackStreamCmd))
          .run(StopAllCmd.make({})),
      ClickedExportCroppedMid: () => $.run(DownloadFileCmd.make({ kind: "croppedMid", name: $.model.songName })),
      PlaybackTick: ({ playheadFullMs, noteLabel, badgeClass }) => ({
        ...$.model,
        playheadFullMs,
        nowPlayingText: noteLabel,
        nowPlayingClass: badgeClass,
      }),
      PlaybackEnded: ({ modeReadout }) => ({
        ...$.model,
        playbackMode: "idle" as const,
        nowPlayingText: "IDLE",
        nowPlayingClass: "badge",
        modeReadout,
      }),
      SlotTagChanged: ({ value }) => ({ ...$.model, slotTag: value }),
      ClickedSlotSave: ({ slotIdx }) =>
        $.run(HidActionCmd.make({ action: "saveSlot", slotA: slotIdx, slotB: 0, loop: $.model.loop, tag: $.model.slotTag })),
      ClickedSlotPlay: ({ slotIdx }) =>
        $.set({ ...$.model, playbackMode: "usbBuffer" }).run(
          HidActionCmd.make({ action: "playSlot", slotA: slotIdx, slotB: 0, loop: false, tag: "" })
        ),
      ClickedSlotSwap: ({ slotIdx }) => {
        if ($.model.swapSourceSlot < 0) return { ...$.model, swapSourceSlot: slotIdx };
        if ($.model.swapSourceSlot === slotIdx) return { ...$.model, swapSourceSlot: -1 };
        const from = $.model.swapSourceSlot;
        return $.set({ ...$.model, swapSourceSlot: -1 }).run(
          HidActionCmd.make({ action: "swapSlots", slotA: from, slotB: slotIdx, loop: false, tag: "" })
        );
      },
      DroppedSlotSwap: ({ fromSlot, toSlot }) => {
        if (fromSlot === toSlot || $.model.hid.protocolVer < 4 || $.model.slotsBusy) return $.model;
        return $.set({ ...$.model, swapSourceSlot: -1 }).run(
          HidActionCmd.make({ action: "swapSlots", slotA: fromSlot, slotB: toSlot, loop: false, tag: "" })
        );
      },
      ClickedCancelSwap: () => ({ ...$.model, swapSourceSlot: -1 }),
      ClickedSlotClear: ({ slotIdx }) =>
        $.run(HidActionCmd.make({ action: "clearSlot", slotA: slotIdx, slotB: 0, loop: false, tag: "" })),
      ClickedExportSlots: () => $.run(ExportSlotsCmd.make({})),
      ClickedImportSlots: () =>
        $.run(
          HtmlFiles.pick(({ files }) => JukeboxMessage.SlotsImportPicked({ files }), {
            accept: [".json", "application/json"],
          })
        ),
      SlotsImportPicked: ({ files }) => {
        const file = files[0];
        if (!file) return $.model;
        return $.run(ImportSlotsCmd.make({ file }));
      },
      SlotsBusyChanged: ({ busy, modeReadout }) => ({ ...$.model, slotsBusy: busy, modeReadout }),
      SongNameChanged: ({ value }) => applyCrop({ ...$.model, songName: value }),
      MaxNotesChanged: ({ value }) => applyCrop({ ...$.model, maxNotes: Math.max(16, Math.min(512, parseInt(value, 10) || 512)) }),
      ClickedCopyC: () => $.run(CopyCCmd.make({ text: $.model.cCode })),
      ClickedDownloadH: () => $.run(DownloadFileCmd.make({ kind: "headerC", name: $.model.songName })),
      StatusUpdated: ({ text }) => ({ ...$.model, modeReadout: text }),
      SpacePressed: () => {
        const activeTag = document.activeElement?.tagName || "";
        if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(activeTag) || $.model.croppedEntries === 0) return $.model;
        if ($.model.playbackMode !== "idle") {
          return $.set({ ...$.model, playbackMode: "idle", nowPlayingText: "IDLE", nowPlayingClass: "badge" })
            .run(Command.interrupt(PlaybackStreamCmd))
            .run(StopAllCmd.make({}));
        }
        return $.set({ ...$.model, playbackMode: "pc", modeReadout: "Playing PC square-wave preview..." }).run(
          PlaybackStreamCmd.make({
            mode: "pc",
            loop: $.model.loop,
            alsoPc: true,
            volume: $.model.volume,
            cropStartMs: $.model.cropStartMs,
          })
        );
      },
    });
  },

  view: (h, model) => {
    const hasNotes = model.croppedEntries > 0;
    const hasHid = model.hid.connected && model.hid.protocolVer > 0;
    const supportsSlots = hasHid && model.hid.protocolVer >= 2;
    const supportsSwap = hasHid && model.hid.protocolVer >= 4;
    const supportsRead = hasHid && model.hid.protocolVer >= 5;
    const slotCount = Math.min(10, model.hid.activeSlotCount || 10);
    const savedCount = model.hid.slots.slice(0, slotCount).filter((s) => s.valid).length;
    const maxSec = Math.max(0.1, model.totalDurationMs / 1000);
    const cropStartSec = model.cropStartMs / 1000;
    const cropEndSec = model.cropEndMs / 1000;
    const cropDurMs = Math.max(0, model.cropEndMs - model.cropStartMs);

    return h.div
      .attr("id", "tabMusic")
      .style({ display: h.props.visible ? "grid" : "none", gap: "14px" })
      .children(
        h.div
          .attr("id", "envBanner")
          .class("banner")
          .style({ display: model.envBanner ? "block" : "none" })
          .children(model.envBanner),

        h.div.class("grid-2").children(
          h.div.class("card").children(
            h.h2.children(
              h.span.children("01 // LOAD TRACK (", h.code.children(".mid"), ", ", h.code.children(".mp3"), ", ", h.code.children(".wav"), ")"),
              h.button.attr("id", "btnDemo").attr("type", "button").on("click", JukeboxMessage.ClickedDemo()).children("LOAD EVA INTRO DEMO")
            ),
            h.div
              .attr("id", "dropzone")
              .class("dropzone", model.dragOver && "dragover")
              .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
              .on("dragenter", () => JukeboxMessage.DragState({ over: true }))
              .on("dragleave", () => JukeboxMessage.DragState({ over: false }))
              .on("drop", ({ files }) => JukeboxMessage.FilesSelected({ files }))
              .on("click", JukeboxMessage.ClickedDropzone())
              .children(
                h.div.style({ fontWeight: "700", fontFamily: "var(--mono)", marginBottom: "4px" }).children("DROP .MID OR AUDIO FILE HERE // CLICK TO BROWSE"),
                h.div.attr("id", "fileSummary").class("muted").children(model.fileSummary)
              ),
            h.div
              .attr("id", "audioBox")
              .class("audio-box")
              .style({ display: model.audioVisible ? "grid" : "none" })
              .children(
                h.div.style({ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }).children(
                  h.strong.style({ fontSize: "0.8rem", fontFamily: "var(--mono)", color: "var(--accent-2)" }).children("AUDIO → MIDI TRANSCRIBER"),
                  h.div.class("btn-row").children(
                    h.button.attr("id", "btnAuditionAudio").class("sm").attr("type", "button").on("click", JukeboxMessage.ClickedAudition()).children("PLAY CLIP"),
                    h.button.attr("id", "btnTranscribe").class("primary sm").attr("type", "button").disabled(model.transcribing).on("click", JukeboxMessage.ClickedTranscribe()).children("TRANSCRIBE → MIDI"),
                    h.button.attr("id", "btnDownloadMid").class("green sm").attr("type", "button").disabled(!model.canDownloadMid).on("click", JukeboxMessage.ClickedDownloadMid()).children("DOWNLOAD .MID")
                  )
                ),
                h.div.class("controls-grid").children(
                  h.label.class("ctrl").children(
                    "Engine",
                    h.select
                      .attr("id", "selAudioEngine")
                      .on("change", ({ value }) => JukeboxMessage.AudioEngineChanged({ value }))
                      .children(
                        h.option.attr("value", "basicPitch").selected(model.audioEngine === "basicPitch").children("Spotify Basic Pitch AI (Neural CDN)"),
                        h.option.attr("value", "yin").selected(model.audioEngine === "yin").children("Offline YIN Pitch Tracker (DSP)")
                      )
                  ),
                  h.label.class("ctrl").children(
                    "Pre-Filter",
                    h.select
                      .attr("id", "selAudioFilter")
                      .on("change", ({ value }) => JukeboxMessage.AudioFilterChanged({ value }))
                      .children(
                        h.option.attr("value", "melody").selected(model.audioFilter === "melody").children("Melody / Vocal Bandpass (130–2800 Hz)"),
                        h.option.attr("value", "raw").selected(model.audioFilter === "raw").children("Full Spectrum (Raw Mono)")
                      )
                  ),
                  h.label.class("ctrl").children(
                    h.span.children("Clip Start: ", h.span.attr("id", "lblClipStart").class("val").children(`${model.clipStartSec.toFixed(1)}s`)),
                    h.input.attr("type", "range").attr("id", "rngClipStart").attr("min", "0").attr("max", String(model.clipMaxSec)).attr("step", "0.5").value(String(model.clipStartSec)).on("input", ({ value }) => JukeboxMessage.ClipStartChanged({ value }))
                  ),
                  h.label.class("ctrl").children(
                    h.span.children("Clip Duration: ", h.span.attr("id", "lblClipDur").class("val").children(`${model.clipDurSec.toFixed(1)}s`)),
                    h.input.attr("type", "range").attr("id", "rngClipDur").attr("min", "5").attr("max", "90").attr("step", "1").value(String(model.clipDurSec)).on("input", ({ value }) => JukeboxMessage.ClipDurChanged({ value }))
                  ),
                  h.label.class("ctrl").children(
                    h.span.children("Onset Threshold: ", h.span.attr("id", "lblOnset").class("val").children(model.onset.toFixed(2))),
                    h.input.attr("type", "range").attr("id", "rngOnset").attr("min", "0.15").attr("max", "0.85").attr("step", "0.05").value(String(model.onset)).on("input", ({ value }) => JukeboxMessage.OnsetChanged({ value }))
                  ),
                  h.label.class("ctrl").children(
                    h.span.children("Confidence: ", h.span.attr("id", "lblFrame").class("val").children(model.frame.toFixed(2))),
                    h.input.attr("type", "range").attr("id", "rngFrame").attr("min", "0.15").attr("max", "0.80").attr("step", "0.05").value(String(model.frame)).on("input", ({ value }) => JukeboxMessage.FrameChanged({ value }))
                  ),
                  h.label.class("ctrl").children(
                    h.span.children("Min Note Length: ", h.span.attr("id", "lblMinNote").class("val").children(`${model.minLen} ms`)),
                    h.input.attr("type", "range").attr("id", "rngMinNote").attr("min", "35").attr("max", "220").attr("step", "15").value(String(model.minLen)).on("input", ({ value }) => JukeboxMessage.MinLenChanged({ value }))
                  )
                ),
                h.div.attr("id", "audioProgressWrap").class("progress-wrap").style({ display: model.transcribing || model.audioProgressPct > 0 ? "block" : "none" }).children(
                  h.div.attr("id", "audioProgressBar").class("progress-bar").style({ width: `${model.audioProgressPct}%` })
                ),
                h.div.attr("id", "audioStatus").class("muted").children(model.audioStatus)
              ),
            h.div.style({ display: "flex", justifyContent: "space-between", alignItems: "center" }).children(
              h.strong.style({ fontSize: "0.78rem", fontFamily: "var(--mono)", color: "var(--text)" }).children("MIDI TRACKS"),
              h.label.style({ fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)", cursor: "pointer" }).children(
                h.input.attr("type", "checkbox").attr("id", "chkIncludeDrums").checked(model.includeDrums).on("change", ({ checked }) => JukeboxMessage.ToggledDrums({ checked })),
                " CH10 DRUMS"
              )
            ),
            h.div.attr("id", "trackList").class("track-list").children(
              ...(model.tracks.length === 0
                ? [h.div.class("muted").children("Load a MIDI or audio file to inspect tracks.")]
                : model.tracks.map((tr) =>
                    h.label.class("track-item").children(
                      h.input.attr("type", "checkbox").checked(tr.selected).on("change", () => JukeboxMessage.ToggledTrack({ index: tr.index })),
                      h.div.children(
                        h.div.class("t-name").children(`${tr.name}${tr.instrument ? ` — ${tr.instrument}` : ""}`),
                        h.div.class("t-meta").children(`${tr.noteCount} notes • ${midiToDisplayName(tr.minPitch)}–${midiToDisplayName(tr.maxPitch)}${tr.isDrums ? " • DRUMS" : ""}`)
                      )
                    )
                  ))
            )
          ),

          h.div.class("card").children(
            h.h2.children("02 // BUZZER SYNTH TUNING"),
            h.div.class("controls-grid").children(
              h.label.class("ctrl").children(
                "Polyphony Mode",
                h.select
                  .attr("id", "selPolyMode")
                  .on("change", ({ value }) => JukeboxMessage.PolyModeChanged({ value }))
                  .children(
                    h.option.attr("value", "skyline").selected(model.polyMode === "skyline").children("Skyline (Highest Active Note)"),
                    h.option.attr("value", "topOnset").selected(model.polyMode === "topOnset").children("Top Note Onsets Only"),
                    h.option.attr("value", "arpeggio").selected(model.polyMode === "arpeggio").children("Chiptune Arpeggio (45 ms)")
                  )
              ),
              h.label.class("ctrl").children(
                h.span.children("Octave Shift: ", h.span.attr("id", "lblOctave").class("val").children(String(model.octaveShift))),
                h.input.attr("type", "range").attr("id", "rngOctave").attr("min", "-3").attr("max", "3").attr("step", "1").value(String(model.octaveShift)).on("input", ({ value }) => JukeboxMessage.OctaveChanged({ value }))
              ),
              h.label.class("ctrl").children(
                h.span.children("Speed: ", h.span.attr("id", "lblSpeed").class("val").children(`${model.speedMult.toFixed(2)}x`)),
                h.input.attr("type", "range").attr("id", "rngSpeed").attr("min", "0.5").attr("max", "2.0").attr("step", "0.05").value(String(model.speedMult)).on("input", ({ value }) => JukeboxMessage.SpeedChanged({ value }))
              ),
              h.label.class("ctrl").children(
                h.span.children("Note Gap: ", h.span.attr("id", "lblGap").class("val").children(`${model.gapMs} ms`)),
                h.input.attr("type", "range").attr("id", "rngGap").attr("min", "0").attr("max", "80").attr("step", "5").value(String(model.gapMs)).on("input", ({ value }) => JukeboxMessage.GapChanged({ value }))
              )
            ),
            h.div.class("check-row").children(
              h.label.children(h.input.attr("type", "checkbox").attr("id", "chkAutoOctave").checked(model.autoOctave).on("change", ({ checked }) => JukeboxMessage.ToggledAutoOctave({ checked })), " AUTO-FIT OCTAVE (C4–C7)"),
              h.label.children(h.input.attr("type", "checkbox").attr("id", "chkLoop").checked(model.loop).on("change", ({ checked }) => JukeboxMessage.ToggledLoop({ checked })), " LOOP PLAYBACK"),
              h.label.children(h.input.attr("type", "checkbox").attr("id", "chkAlsoPcAudio").checked(model.alsoPcAudio).on("change", ({ checked }) => JukeboxMessage.ToggledAlsoPc({ checked })), " MIRROR PC AUDIO")
            ),
            h.div.attr("id", "convStats").class("muted").children(model.convStats)
          )
        ),

        h.div.class("card").children(
          h.h2.children(
            h.span.children("03 // TIMELINE CROPPER & PLAYBACK"),
            h.div.class("btn-row").children(
              h.span.attr("id", "cropFitBadge").class(model.cropFitClass).children(model.cropFitText),
              h.span.attr("id", "nowPlayingNote").class(model.nowPlayingClass).children(model.nowPlayingText)
            )
          ),
          h.div.class("muted").children("Drag the Start (", h.code.children("S"), ") and End (", h.code.children("E"), ") markers on the piano roll to trim before saving to Flash."),
          h.canvas
            .attr("id", "roll")
            .attr("width", "1680")
            .attr("height", "204")
            .onMount(
              PianoRollMount({
                cropStartMs: model.cropStartMs,
                cropEndMs: model.cropEndMs,
                totalDurationMs: model.totalDurationMs,
                playheadFullMs: model.playheadFullMs,
                rollVersion: model.rollVersion,
              }).pipe(Mount.map(({ kind, fullMs }) => JukeboxMessage.RollDragged({ kind, fullMs })))
            ),
          h.div.class("crop-panel").children(
            h.label.class("ctrl").children(
              h.span.children("Crop Start (sec)"),
              h.div.class("crop-pair").children(
                h.input.attr("type", "range").attr("id", "rngCropStart").attr("min", "0").attr("max", maxSec.toFixed(1)).attr("step", "0.1").value(cropStartSec.toFixed(1)).on("input", ({ value }) => JukeboxMessage.CropStartChanged({ value })),
                h.input.attr("type", "number").attr("id", "numCropStart").attr("min", "0").attr("max", maxSec.toFixed(1)).attr("step", "0.1").value(cropStartSec.toFixed(1)).on("input", ({ value }) => JukeboxMessage.CropStartChanged({ value }))
              )
            ),
            h.label.class("ctrl").children(
              h.span.children("Crop End (sec)"),
              h.div.class("crop-pair").children(
                h.input.attr("type", "range").attr("id", "rngCropEnd").attr("min", "0").attr("max", maxSec.toFixed(1)).attr("step", "0.1").value(cropEndSec.toFixed(1)).on("input", ({ value }) => JukeboxMessage.CropEndChanged({ value })),
                h.input.attr("type", "number").attr("id", "numCropEnd").attr("min", "0").attr("max", maxSec.toFixed(1)).attr("step", "0.1").value(cropEndSec.toFixed(1)).on("input", ({ value }) => JukeboxMessage.CropEndChanged({ value }))
              )
            ),
            h.div.class("ctrl").style({ justifyContent: "flex-end" }).children(
              h.span.children("Quick Crop"),
              h.div.class("btn-row").children(
                h.button.attr("id", "btnCropSetStart").class("sm").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedCropSetStart()).children("START = PLAYHEAD"),
                h.button.attr("id", "btnCropSetEnd").class("sm").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedCropSetEnd()).children("END = PLAYHEAD"),
                h.button.attr("id", "btnCropFitSlot").class("sm amber").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedCropFitSlot()).children(`FIT SLOT (${model.hid.slotMaxNotes || 252})`),
                h.button.attr("id", "btnCropReset").class("sm").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedCropReset()).children("FULL")
              )
            )
          ),
          h.div.class("status-bar").children(
            h.span.attr("id", "timeReadout").children(`Crop: ${formatTime(model.cropStartMs)} → ${formatTime(model.cropEndMs)} (${(cropDurMs / 1000).toFixed(1)}s)`),
            h.span.attr("id", "modeReadout").children(model.modeReadout)
          ),
          h.div.class("btn-row").children(
            h.button.attr("id", "btnPcPlay").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedPcPlay()).children("PC PREVIEW"),
            h.button.attr("id", "btnUsbUpload").class("green").attr("type", "button").disabled(!hasNotes || !hasHid).on("click", JukeboxMessage.ClickedUsbUpload()).children("UPLOAD RAM (≤512)"),
            h.button.attr("id", "btnUsbStream").class("primary").attr("type", "button").disabled(!hasNotes || !hasHid).on("click", JukeboxMessage.ClickedUsbStream()).children("LIVE STREAM"),
            h.button.attr("id", "btnStop").class("danger").attr("type", "button").disabled(model.playbackMode === "idle" && !hasHid).on("click", JukeboxMessage.ClickedStop()).children("STOP ALL"),
            h.button.attr("id", "btnDownloadCroppedMid").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedExportCroppedMid()).children("EXPORT .MID"),
            h.label.style({ marginLeft: "auto", display: "flex", alignItems: "center", gap: "6px", fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
              "VOL",
              h.input.attr("type", "range").attr("id", "rngVolume").attr("min", "0").attr("max", "0.4").attr("step", "0.02").value(String(model.volume)).on("input", ({ value }) => JukeboxMessage.VolumeChanged({ value })).style({ width: "100px" })
            )
          )
        ),

        h.div.class("card").children(
          h.h2.children(
            h.span.children("04 // PERSISTENT FLASH SLOTS (MO(1) + 1..0)"),
            h.div.class("btn-row").children(
              h.label.style({ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.74rem", color: "var(--muted)" }).children(
                "TAG",
                h.input.attr("type", "text").attr("id", "txtSlotTag").attr("maxlength", "7").value(model.slotTag).on("input", ({ value }) => JukeboxMessage.SlotTagChanged({ value })).style({ width: "92px", padding: "3px 6px" })
              ),
              h.button.attr("id", "btnExportSlots").class("sm").attr("type", "button").disabled(!supportsRead || model.slotsBusy || savedCount === 0).on("click", JukeboxMessage.ClickedExportSlots()).children("BACKUP JSON"),
              h.button.attr("id", "btnImportSlots").class("sm").attr("type", "button").disabled(!supportsSlots || model.slotsBusy).on("click", JukeboxMessage.ClickedImportSlots()).children("RESTORE JSON"),
              h.span
                .attr("id", "flashInfoBadge")
                .class("badge", supportsSlots ? "ok" : "")
                .children(supportsSlots ? `${savedCount}/${slotCount} SAVED (${model.hid.slotMaxNotes} NOTES MAX)` : "STOP: MO(1)+BSPC")
            )
          ),
          h.div
            .attr("id", "swapBanner")
            .class("swap-hint", model.swapSourceSlot >= 0 && "active")
            .children(
              h.span.attr("id", "swapBannerText").children(
                model.swapSourceSlot >= 0
                  ? `Swapping Slot ${model.swapSourceSlot + 1} (MO(1)+${slotKeyLabel(model.swapSourceSlot)}) — click a destination slot.`
                  : "Select a destination slot to swap."
              ),
              h.button.attr("id", "btnCancelSwap").class("sm").attr("type", "button").on("click", JukeboxMessage.ClickedCancelSwap()).children("CANCEL")
            ),
          h.div.attr("id", "slotsGrid").class("slots-grid").children(
            ...model.hid.slots.slice(0, slotCount).map((s) => {
              const isSwapSrc = model.swapSourceSlot === s.index;
              return h.div
                .class("slot-card", s.valid && "saved", isSwapSrc && "swap-source")
                .draggable(supportsSwap ? { "text/x-slot-idx": String(s.index) } : {})
                .dropTarget({ accepts: ["text/x-slot-idx"], dropEffect: "move" })
                .on("drop", ({ data }) => {
                  const fromSlot = parseInt(data["text/x-slot-idx"] || "", 10);
                  return Number.isInteger(fromSlot) ? JukeboxMessage.DroppedSlotSwap({ fromSlot, toSlot: s.index }) : undefined;
                })
                .children(
                  h.div.class("slot-head").children(
                    h.span.class("slot-title").children(`Slot ${s.index + 1}`),
                    h.span.class("slot-key").children(`MO(1)+${slotKeyLabel(s.index)}`)
                  ),
                  h.div.class("slot-meta").children(
                    s.valid
                      ? `${s.title || `slot_${s.index + 1}`} • ${s.noteCount} notes @ ${s.bpm} BPM${s.loop ? " (loop)" : ""}`
                      : "Empty slot"
                  ),
                  h.div.class("btn-row").children(
                    h.button.class("sm green").attr("type", "button").disabled(!supportsSlots || !hasNotes || model.slotsBusy).on("click", JukeboxMessage.ClickedSlotSave({ slotIdx: s.index })).children(s.valid ? "Overwrite" : "Save"),
                    h.button.class("sm primary").attr("type", "button").disabled(!supportsSlots || !s.valid || model.slotsBusy).on("click", JukeboxMessage.ClickedSlotPlay({ slotIdx: s.index })).children("Play"),
                    h.button.class("sm").attr("type", "button").disabled(!supportsSwap || model.slotsBusy).on("click", JukeboxMessage.ClickedSlotSwap({ slotIdx: s.index })).children(isSwapSrc ? "Cancel" : model.swapSourceSlot >= 0 ? "Here" : "Swap"),
                    h.button.class("sm danger").attr("type", "button").disabled(!supportsSlots || !s.valid || model.slotsBusy).on("click", JukeboxMessage.ClickedSlotClear({ slotIdx: s.index })).children("Clear")
                  )
                );
            })
          )
        ),

        h.details.class("card").children(
          h.summary.children(
            h.span.children("05 // QMK ", h.code.children("SONG(...)"), " C EXPORTER"),
            h.span.class("badge").children("EXPAND")
          ),
          h.div.class("btn-row").style({ marginBottom: "10px" }).children(
            h.label.style({ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
              "ARRAY NAME",
              h.input.attr("type", "text").attr("id", "txtSongName").value(model.songName).on("input", ({ value }) => JukeboxMessage.SongNameChanged({ value })).style({ width: "170px" })
            ),
            h.label.style({ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.76rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
              "MAX NOTES",
              h.input.attr("type", "number").attr("id", "numMaxNotes").attr("min", "16").attr("max", "512").attr("step", "16").value(String(model.maxNotes)).on("input", ({ value }) => JukeboxMessage.MaxNotesChanged({ value })).style({ width: "76px" })
            ),
            h.button.attr("id", "btnCopyC").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedCopyC()).children("COPY C"),
            h.button.attr("id", "btnDownloadH").attr("type", "button").disabled(!hasNotes).on("click", JukeboxMessage.ClickedDownloadH()).children("DOWNLOAD .H")
          ),
          h.textarea
            .attr("id", "cOutput")
            .attr("readonly", "")
            .attr("spellcheck", "false")
            .attr("placeholder", "// Load a track to generate QMK SONG(...) C code.")
            .value(model.cCode)
        )
      );
  },
});

export const MusicJukeboxCommandsLive = Layer.mergeAll(
  LoadDemoCmd.layer,
  LoadFileCmd.layer,
  AuditionCmd.layer,
  TranscribeCmd.layer,
  ReextractAudioCmd.layer,
  RecomputeCmd.layer,
  ApplyCropCmd.layer,
  ToggleTrackCmd.layer,
  FitSlotCmd.layer,
  PlaybackStreamCmd.layer,
  StopAllCmd.layer,
  HidActionCmd.layer,
  ExportSlotsCmd.layer,
  ImportSlotsCmd.layer,
  DownloadFileCmd.layer,
  CopyCCmd.layer,
  HidStateSubLive
);
