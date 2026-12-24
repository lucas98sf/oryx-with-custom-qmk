// Pure MIDI/DSP/QMK engine + Effect-wrapped WebAudio synth & Audio->MIDI transcriber
import { Context, Data, Effect, Layer } from "effect";

export class MidiAudioError extends Data.TaggedError("MidiAudioError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface MidiNote {
  readonly startTick: number;
  readonly endTick: number;
  readonly midi: number;
  readonly vel: number;
  readonly channel: number;
  startMs: number;
  endMs: number;
}

export interface MidiTrack {
  readonly index: number;
  readonly name: string;
  readonly instrument: string;
  readonly isDrums: boolean;
  readonly notes: MidiNote[];
  minPitch: number;
  maxPitch: number;
  avgPitch: number;
  polyRatio: number;
  melodyScore: number;
}

export interface ParsedMidi {
  readonly format: number;
  readonly ticksPerBeat: number;
  readonly initialBpm: number;
  readonly totalDurationMs: number;
  readonly tracks: MidiTrack[];
}

export interface TimelineEvent {
  readonly isRest: boolean;
  readonly midi: number;
  readonly freq: number;
  readonly startMs: number;
  readonly durationMs: number;
  readonly origStartMs?: number;
}

export interface FullTimeline {
  readonly events: TimelineEvent[];
  readonly totalMs: number;
  readonly effectiveOctaveShift: number;
  readonly baseBpm: number;
}

export interface CroppedTimeline {
  readonly events: TimelineEvent[];
  readonly durationMs: number;
}

export interface QmkNote {
  readonly isRest: boolean;
  readonly macro: string;
  readonly freqX10: number;
  units: number;
}

export interface QmkResult {
  readonly bpm: number;
  readonly notes: QmkNote[];
  readonly truncated: boolean;
}

export interface TranscribedNote {
  readonly startSec: number;
  readonly durationSec: number;
  readonly midi: number;
  amplitude: number;
}

export interface CachedTranscription {
  readonly engine: "basicPitch" | "yin";
  readonly filename: string;
  readonly filterMode: "melody" | "raw";
  readonly rawData: unknown;
}

const QMK_PITCH_NAMES = ["C", "DF", "D", "EF", "E", "F", "GF", "G", "AF", "A", "BF", "B"];
const DISPLAY_PITCH_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

export const GM_INSTRUMENTS = [
  "Acoustic Grand Piano","Bright Acoustic Piano","Electric Grand Piano","Honky-tonk Piano",
  "Electric Piano 1","Electric Piano 2","Harpsichord","Clavinet",
  "Celesta","Glockenspiel","Music Box","Vibraphone","Marimba","Xylophone","Tubular Bells","Dulcimer",
  "Drawbar Organ","Percussive Organ","Rock Organ","Church Organ","Reed Organ","Accordion","Harmonica","Tango Accordion",
  "Acoustic Guitar (nylon)","Acoustic Guitar (steel)","Electric Guitar (jazz)","Electric Guitar (clean)",
  "Electric Guitar (muted)","Overdriven Guitar","Distortion Guitar","Guitar Harmonics",
  "Acoustic Bass","Electric Bass (finger)","Electric Bass (pick)","Fretless Bass","Slap Bass 1","Slap Bass 2","Synth Bass 1","Synth Bass 2",
  "Violin","Viola","Cello","Contrabass","Tremolo Strings","Pizzicato Strings","Orchestral Harp","Timpani",
  "String Ensemble 1","String Ensemble 2","Synth Strings 1","Synth Strings 2","Choir Aahs","Voice Oohs","Synth Voice","Orchestra Hit",
  "Trumpet","Trombone","Tuba","Muted Trumpet","French Horn","Brass Section","Synth Brass 1","Synth Brass 2",
  "Soprano Sax","Alto Sax","Tenor Sax","Baritone Sax","Oboe","English Horn","Bassoon","Clarinet",
  "Piccolo","Flute","Recorder","Pan Flute","Blown Bottle","Shakuhachi","Whistle","Ocarina",
  "Lead 1 (square)","Lead 2 (sawtooth)","Lead 3 (calliope)","Lead 4 (chiff)","Lead 5 (charang)","Lead 6 (voice)","Lead 7 (fifths)","Lead 8 (bass + lead)",
  "Pad 1 (new age)","Pad 2 (warm)","Pad 3 (polysynth)","Pad 4 (choir)","Pad 5 (bowed)","Pad 6 (metallic)","Pad 7 (halo)","Pad 8 (sweep)",
  "FX 1 (rain)","FX 2 (soundtrack)","FX 3 (crystal)","FX 4 (atmosphere)","FX 5 (brightness)","FX 6 (goblins)","FX 7 (echoes)","FX 8 (sci-fi)",
  "Sitar","Banjo","Shamisen","Koto","Kalimba","Bagpipe","Fiddle","Shanai",
  "Tinkle Bell","Agogo","Steel Drums","Woodblock","Taiko Drum","Melodic Tom","Synth Drum","Reverse Cymbal",
  "Guitar Fret Noise","Breath Noise","Seashore","Bird Tweet","Telephone Ring","Helicopter","Applause","Gunshot",
];

export function midiToFreq(midi: number): number {
  return 440.0 * Math.pow(2, (midi - 69) / 12);
}

export function freqToMidi(freq: number): number {
  return Math.round(69 + 12 * Math.log2(freq / 440.0));
}

export function midiToDisplayName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const oct = Math.floor(clamped / 12) - 1;
  return DISPLAY_PITCH_NAMES[clamped % 12] + oct;
}

export function midiToQmkMacro(midi: number): string {
  let n = Math.round(midi);
  while (n < 12) n += 12;
  while (n > 119) n -= 12;
  const oct = Math.floor(n / 12) - 1;
  return "_" + QMK_PITCH_NAMES[n % 12] + oct;
}

export function formatTime(ms: number): string {
  const totalSec = Math.max(0, ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = (totalSec % 60).toFixed(1).padStart(4, "0");
  return `${min}:${sec}`;
}

export function slotKeyLabel(slotIdx: number): string {
  return slotIdx === 9 ? "0" : String(slotIdx + 1);
}

function writeVarLen(v: number): number[] {
  let val = Math.max(0, Math.round(v));
  const out = [val & 0x7f];
  while ((val >>>= 7) > 0) out.unshift((val & 0x7f) | 0x80);
  return out;
}

export function encodeNotesToSmfBuffer(
  noteList: ReadonlyArray<TranscribedNote>,
  bpm = 120,
  trackTitle = "Transcribed Audio",
  program = 80
): ArrayBuffer {
  const tpq = 480;
  const secToTick = (sec: number) => Math.max(0, Math.round((sec * bpm * tpq) / 60));
  const midiEvents: Array<{ tick: number; type: "on" | "off"; midi: number; vel: number }> = [];

  for (const n of noteList) {
    const m = Math.max(12, Math.min(119, Math.round(n.midi)));
    const sTick = secToTick(n.startSec);
    const eTick = Math.max(sTick + 12, secToTick(n.startSec + n.durationSec));
    const vel = Math.max(20, Math.min(127, Math.round((n.amplitude ?? 0.8) * 127)));
    midiEvents.push({ tick: sTick, type: "on", midi: m, vel });
    midiEvents.push({ tick: eTick, type: "off", midi: m, vel: 0 });
  }

  midiEvents.sort((a, b) => a.tick - b.tick || (a.type === "off" ? -1 : 1) - (b.type === "off" ? -1 : 1));

  const trk: number[] = [];
  const safeTitle = (trackTitle || "Transcribed").replace(/[^\x20-\x7e]/g, "").slice(0, 48) || "Transcribed";
  trk.push(0x00, 0xff, 0x03, safeTitle.length, ...[...safeTitle].map((c) => c.charCodeAt(0)));
  const us = Math.round(60000000 / Math.max(20, Math.min(255, bpm)));
  trk.push(0x00, 0xff, 0x51, 0x03, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff);
  trk.push(0x00, 0xc0, program & 0x7f);

  let lastTick = 0;
  for (const ev of midiEvents) {
    const delta = Math.max(0, ev.tick - lastTick);
    lastTick = ev.tick;
    trk.push(...writeVarLen(delta), ev.type === "on" ? 0x90 : 0x80, ev.midi, ev.vel);
  }
  trk.push(0x00, 0xff, 0x2f, 0x00);

  const out = new Uint8Array(14 + 8 + trk.length);
  const dv = new DataView(out.buffer);
  out.set([0x4d, 0x54, 0x68, 0x64], 0);
  dv.setUint32(4, 6, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 1, false);
  dv.setUint16(12, tpq, false);
  out.set([0x4d, 0x54, 0x72, 0x6b], 14);
  dv.setUint32(18, trk.length, false);
  out.set(trk, 22);
  return out.buffer;
}

export function parseMidiFile(arrayBuffer: ArrayBuffer): ParsedMidi {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let pos = 0;

  function readAscii(len: number): string {
    let s = "";
    for (let i = 0; i < len && pos + i < bytes.length; i++) {
      s += String.fromCharCode(bytes[pos + i]);
    }
    pos += len;
    return s;
  }

  function readVarLen(endPos: number): number {
    let value = 0;
    let count = 0;
    while (pos < endPos && count < 4) {
      const b = bytes[pos++];
      value = (value << 7) | (b & 0x7f);
      count++;
      if ((b & 0x80) === 0) break;
    }
    return value;
  }

  if (bytes.length < 14 || readAscii(4) !== "MThd") {
    throw new Error("Not a valid Standard MIDI File (missing MThd header).");
  }
  const hdrLen = view.getUint32(pos, false);
  pos += 4;
  const format = view.getUint16(pos, false);
  const numTracks = view.getUint16(pos + 2, false);
  const division = view.getUint16(pos + 4, false);
  pos += hdrLen;

  let ticksPerBeat = 480;
  if ((division & 0x8000) === 0) {
    ticksPerBeat = division || 480;
  } else {
    const fps = 256 - (division >> 8);
    const subFrames = division & 0xff;
    ticksPerBeat = Math.max(1, Math.round((fps * subFrames) / 2));
  }

  const tempoChanges = [{ tick: 0, usPerBeat: 500000 }];
  const rawTracks: MidiTrack[] = [];

  for (let t = 0; t < numTracks && pos + 8 <= bytes.length; t++) {
    const chunkId = readAscii(4);
    const chunkLen = view.getUint32(pos, false);
    pos += 4;
    const trackEnd = Math.min(bytes.length, pos + chunkLen);
    if (chunkId !== "MTrk") {
      pos = trackEnd;
      continue;
    }

    let tick = 0;
    let runningStatus = 0;
    let trackName = "";
    let instrumentName = "";
    let program = -1;
    const openNotes = new Map<number, Array<{ startTick: number; vel: number }>>();
    const notes: MidiNote[] = [];
    const channelsUsed = new Set<number>();

    while (pos < trackEnd) {
      const delta = readVarLen(trackEnd);
      tick += delta;
      if (pos >= trackEnd) break;

      let status = bytes[pos];
      if (status < 0x80) {
        if (!runningStatus) {
          pos++;
          continue;
        }
        status = runningStatus;
      } else {
        pos++;
        if (status < 0xf0) runningStatus = status;
        else if (status === 0xf0 || status === 0xf7) runningStatus = 0;
      }

      const type = status & 0xf0;
      const ch = status & 0x0f;

      if (type === 0x90 || type === 0x80) {
        const pitch = bytes[pos++] ?? 0;
        const vel = bytes[pos++] ?? 0;
        const key = (ch << 8) | pitch;
        channelsUsed.add(ch);
        if (type === 0x90 && vel > 0) {
          let stack = openNotes.get(key);
          if (!stack) {
            stack = [];
            openNotes.set(key, stack);
          }
          stack.push({ startTick: tick, vel });
        } else {
          const stack = openNotes.get(key);
          if (stack && stack.length > 0) {
            const started = stack.shift()!;
            if (tick > started.startTick) {
              notes.push({ startTick: started.startTick, endTick: tick, midi: pitch, vel: started.vel, channel: ch, startMs: 0, endMs: 0 });
            }
          }
        }
      } else if (type === 0xa0 || type === 0xb0 || type === 0xe0) {
        pos += 2;
      } else if (type === 0xc0) {
        const prog = bytes[pos++] ?? 0;
        if (program < 0) program = prog;
        channelsUsed.add(ch);
      } else if (type === 0xd0) {
        pos += 1;
      } else if (status === 0xff) {
        const metaType = bytes[pos++] ?? 0;
        const metaLen = readVarLen(trackEnd);
        const metaEnd = Math.min(trackEnd, pos + metaLen);
        if (metaType === 0x51 && metaLen === 3 && pos + 3 <= bytes.length) {
          const usPerBeat = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
          if (usPerBeat > 0) tempoChanges.push({ tick, usPerBeat });
        } else if (metaType === 0x03 || metaType === 0x04) {
          let text = "";
          for (let i = pos; i < metaEnd; i++) {
            const c = bytes[i];
            if (c >= 32 && c < 127) text += String.fromCharCode(c);
          }
          if (metaType === 0x03 && text.trim()) trackName = text.trim();
          if (metaType === 0x04 && text.trim()) instrumentName = text.trim();
        }
        pos = metaEnd;
      } else if (status === 0xf0 || status === 0xf7) {
        const sysexLen = readVarLen(trackEnd);
        pos = Math.min(trackEnd, pos + sysexLen);
      } else {
        pos++;
      }
    }

    for (const [key, stack] of openNotes.entries()) {
      const pitch = key & 0x7f;
      const ch = key >> 8;
      for (const s of stack) {
        if (tick > s.startTick) {
          notes.push({ startTick: s.startTick, endTick: tick, midi: pitch, vel: s.vel, channel: ch, startMs: 0, endMs: 0 });
        }
      }
    }

    if (notes.length > 0) {
      if (format === 0 && channelsUsed.size > 1) {
        const byCh = new Map<number, MidiNote[]>();
        for (const n of notes) {
          const list = byCh.get(n.channel) ?? [];
          list.push(n);
          byCh.set(n.channel, list);
        }
        for (const [ch, chNotes] of byCh.entries()) {
          rawTracks.push({
            index: rawTracks.length,
            name: trackName ? `${trackName} (Ch ${ch + 1})` : `Channel ${ch + 1}`,
            instrument: ch === 9 ? "Percussion / Drums" : GM_INSTRUMENTS[program] || instrumentName || "",
            isDrums: ch === 9,
            notes: chNotes,
            minPitch: 0,
            maxPitch: 127,
            avgPitch: 60,
            polyRatio: 0,
            melodyScore: 0,
          });
        }
      } else {
        const onlyDrums = channelsUsed.size > 0 && [...channelsUsed].every((c) => c === 9);
        rawTracks.push({
          index: rawTracks.length,
          name: trackName || instrumentName || `Track ${t + 1}`,
          instrument: onlyDrums ? "Percussion / Drums" : GM_INSTRUMENTS[program] || instrumentName || "",
          isDrums: onlyDrums,
          notes,
          minPitch: 0,
          maxPitch: 127,
          avgPitch: 60,
          polyRatio: 0,
          melodyScore: 0,
        });
      }
    }
    pos = trackEnd;
  }

  tempoChanges.sort((a, b) => a.tick - b.tick);
  const tempoSegments: Array<{ tick: number; baseMs: number; usPerBeat: number }> = [];
  let accMs = 0;
  let lastTick = 0;
  let curUsPerBeat = 500000;
  for (const tc of tempoChanges) {
    if (tc.tick > lastTick) {
      accMs += ((tc.tick - lastTick) * curUsPerBeat) / (ticksPerBeat * 1000);
      lastTick = tc.tick;
    }
    curUsPerBeat = tc.usPerBeat;
    if (tempoSegments.length && tempoSegments[tempoSegments.length - 1].tick === tc.tick) {
      tempoSegments[tempoSegments.length - 1].usPerBeat = curUsPerBeat;
    } else {
      tempoSegments.push({ tick: tc.tick, baseMs: accMs, usPerBeat: curUsPerBeat });
    }
  }
  if (!tempoSegments.length) tempoSegments.push({ tick: 0, baseMs: 0, usPerBeat: 500000 });

  function tickToMs(tick: number): number {
    let seg = tempoSegments[0];
    for (let i = 1; i < tempoSegments.length; i++) {
      if (tempoSegments[i].tick <= tick) seg = tempoSegments[i];
      else break;
    }
    return seg.baseMs + ((tick - seg.tick) * seg.usPerBeat) / (ticksPerBeat * 1000);
  }

  let totalDurationMs = 0;
  for (const tr of rawTracks) {
    tr.notes.sort((a, b) => a.startTick - b.startTick || b.midi - a.midi);
    let minPitch = 127;
    let maxPitch = 0;
    let pitchSum = 0;
    let overlapCount = 0;
    let maxEndSoFar = -1;
    for (const n of tr.notes) {
      n.startMs = tickToMs(n.startTick);
      n.endMs = Math.max(n.startMs + 15, tickToMs(n.endTick));
      if (n.endMs > totalDurationMs) totalDurationMs = n.endMs;
      if (n.midi < minPitch) minPitch = n.midi;
      if (n.midi > maxPitch) maxPitch = n.midi;
      pitchSum += n.midi;
      if (n.startTick < maxEndSoFar) overlapCount++;
      if (n.endTick > maxEndSoFar) maxEndSoFar = n.endTick;
    }
    tr.minPitch = minPitch;
    tr.maxPitch = maxPitch;
    tr.avgPitch = pitchSum / tr.notes.length;
    tr.polyRatio = overlapCount / tr.notes.length;
  }

  for (const tr of rawTracks) {
    if (tr.isDrums) {
      tr.melodyScore = -999;
      continue;
    }
    let score = 0;
    const lower = (tr.name + " " + tr.instrument).toLowerCase();
    if (/(melody|vocal|voice|lead|main|theme|sing|soprano|flute|violin|trumpet|oboe|choir|transcribed)/.test(lower)) score += 45;
    if (/(bass|drum|perc|pad|chord|accomp|left|lh|fx)/.test(lower)) score -= 40;
    score += Math.max(0, 30 - Math.abs(tr.avgPitch - 70) * 1.3);
    score += (1 - Math.min(1, tr.polyRatio)) * 22;
    score += Math.min(25, Math.log2(tr.notes.length + 1) * 3.5);
    tr.melodyScore = score;
  }

  const initialBpm = Math.round(60000000 / tempoSegments[0].usPerBeat);
  return { format, ticksPerBeat, initialBpm, totalDurationMs, tracks: rawTracks };
}

export function buildFullMonophonicTimeline(
  midiData: ParsedMidi,
  selectedTrackIndices: ReadonlySet<number>,
  opts: {
    readonly includeDrums: boolean;
    readonly polyMode: "skyline" | "topOnset" | "arpeggio";
    readonly manualOctave: number;
    readonly autoOctave: boolean;
    readonly speedMult: number;
    readonly repeatGapMs: number;
  }
): FullTimeline {
  const { includeDrums, polyMode, manualOctave, autoOctave, speedMult, repeatGapMs } = opts;

  const pool: Array<{ startMs: number; endMs: number; midi: number }> = [];
  for (const idx of selectedTrackIndices) {
    const tr = midiData.tracks[idx];
    if (!tr || (tr.isDrums && !includeDrums)) continue;
    for (const n of tr.notes) {
      if (!includeDrums && n.channel === 9) continue;
      const s = n.startMs / speedMult;
      const e = n.endMs / speedMult;
      if (e <= 0) continue;
      pool.push({ startMs: Math.max(0, s), endMs: Math.max(10, e), midi: n.midi });
    }
  }

  if (pool.length === 0) {
    return { events: [], totalMs: 0, effectiveOctaveShift: manualOctave, baseBpm: midiData.initialBpm };
  }

  pool.sort((a, b) => a.startMs - b.startMs || b.midi - a.midi);

  let autoShift = 0;
  if (autoOctave) {
    const pitches = pool.map((n) => n.midi).sort((a, b) => a - b);
    const median = pitches[Math.floor(pitches.length / 2)];
    while (median + (autoShift + manualOctave) * 12 < 60) autoShift++;
    while (median + (autoShift + manualOctave) * 12 > 93) autoShift--;
  }
  const totalOctShift = manualOctave + autoShift;

  let monoNotes: Array<{ startMs: number; endMs: number; midi: number; retrigger?: boolean }> = [];
  if (polyMode === "topOnset") {
    const active: Array<{ startMs: number; endMs: number; midi: number }> = [];
    for (const n of pool) {
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].endMs <= n.startMs + 1) active.splice(i, 1);
      }
      const highestActive = active.reduce((m, a) => Math.max(m, a.midi), -1);
      active.push(n);
      if (n.midi >= highestActive) {
        if (monoNotes.length > 0 && monoNotes[monoNotes.length - 1].endMs > n.startMs) {
          monoNotes[monoNotes.length - 1].endMs = n.startMs;
        }
        monoNotes.push({ startMs: n.startMs, endMs: n.endMs, midi: n.midi });
      }
    }
    monoNotes = monoNotes.filter((n) => n.endMs - n.startMs >= 8);
  } else {
    const boundaries = new Set<number>();
    for (const n of pool) {
      boundaries.add(Math.round(n.startMs * 10) / 10);
      boundaries.add(Math.round(n.endMs * 10) / 10);
    }
    const times = [...boundaries].sort((a, b) => a - b);
    let pIdx = 0;
    const active: Array<{ startMs: number; endMs: number; midi: number; fresh: boolean }> = [];

    for (let i = 0; i < times.length - 1; i++) {
      const t0 = times[i];
      const t1 = times[i + 1];
      if (t1 - t0 < 4) continue;

      while (pIdx < pool.length && pool[pIdx].startMs <= t0 + 0.2) {
        active.push({ ...pool[pIdx], fresh: true });
        pIdx++;
      }
      for (let k = active.length - 1; k >= 0; k--) {
        if (active[k].endMs <= t0 + 0.2) active.splice(k, 1);
      }
      if (active.length === 0) continue;

      if (polyMode === "arpeggio" && active.length > 1 && t1 - t0 >= 55) {
        const uniquePitches = [...new Set(active.map((a) => a.midi))].sort((a, b) => a - b);
        let cursor = t0;
        let stepIdx = 0;
        while (cursor < t1 - 2) {
          const next = Math.min(t1, cursor + 45);
          monoNotes.push({ startMs: cursor, endMs: next, midi: uniquePitches[stepIdx % uniquePitches.length], retrigger: true });
          cursor = next;
          stepIdx++;
        }
        for (const a of active) a.fresh = false;
      } else {
        let top = active[0];
        for (const a of active) {
          if (a.midi > top.midi || (a.midi === top.midi && a.fresh)) top = a;
        }
        const retriggeredTop = Boolean(top.fresh);
        for (const a of active) a.fresh = false;

        const prev = monoNotes[monoNotes.length - 1];
        if (prev && prev.midi === top.midi && Math.abs(prev.endMs - t0) < 1.5 && !retriggeredTop) {
          prev.endMs = t1;
        } else {
          monoNotes.push({ startMs: t0, endMs: t1, midi: top.midi, retrigger: retriggeredTop });
        }
      }
    }
  }

  const events: TimelineEvent[] = [];
  let cursorMs = 0;
  if (monoNotes.length > 0 && monoNotes[0].startMs > 0) {
    const leadTrim = monoNotes[0].startMs;
    for (const n of monoNotes) {
      n.startMs -= leadTrim;
      n.endMs -= leadTrim;
    }
  }

  for (let i = 0; i < monoNotes.length; i++) {
    const cur = monoNotes[i];
    const next = monoNotes[i + 1];
    let shiftedMidi = cur.midi + totalOctShift * 12;
    while (shiftedMidi < 12) shiftedMidi += 12;
    while (shiftedMidi > 119) shiftedMidi -= 12;

    if (cur.startMs > cursorMs + 8) {
      events.push({ isRest: true, midi: -1, freq: 0, startMs: cursorMs, durationMs: cur.startMs - cursorMs });
    }

    let endMs = cur.endMs;
    if (repeatGapMs > 0 && next && next.midi + totalOctShift * 12 === shiftedMidi && next.startMs - endMs < repeatGapMs) {
      const dur = endMs - cur.startMs;
      const actualGap = Math.min(repeatGapMs, Math.max(12, dur * 0.25));
      if (dur > actualGap + 15) endMs = next.startMs - actualGap;
    }

    const playDur = Math.max(12, endMs - cur.startMs);
    events.push({ isRest: false, midi: shiftedMidi, freq: midiToFreq(shiftedMidi), startMs: cur.startMs, durationMs: playDur });
    cursorMs = cur.startMs + playDur;
  }

  const totalMs = events.length ? events[events.length - 1].startMs + events[events.length - 1].durationMs : 0;
  const scaledBpm = Math.max(20, Math.min(255, Math.round(midiData.initialBpm * speedMult)));
  return { events, totalMs, effectiveOctaveShift: totalOctShift, baseBpm: scaledBpm };
}

export function cropTimelineEvents(fullEvents: ReadonlyArray<TimelineEvent>, cropStartMs: number, cropEndMs: number): CroppedTimeline {
  const sliced: Array<{ isRest: boolean; midi: number; freq: number; origStartMs: number; startMs: number; durationMs: number }> = [];
  for (const ev of fullEvents) {
    const s = Math.max(cropStartMs, ev.startMs);
    const e = Math.min(cropEndMs, ev.startMs + ev.durationMs);
    if (e - s >= 10) {
      sliced.push({
        isRest: ev.isRest,
        midi: ev.midi,
        freq: ev.freq,
        origStartMs: s,
        startMs: s - cropStartMs,
        durationMs: e - s,
      });
    }
  }
  while (sliced.length > 0 && sliced[0].isRest) sliced.shift();
  while (sliced.length > 0 && sliced[sliced.length - 1].isRest) sliced.pop();
  if (sliced.length > 0 && sliced[0].startMs > 0) {
    const shift = sliced[0].startMs;
    for (const ev of sliced) ev.startMs -= shift;
  }
  const durationMs = sliced.length ? sliced[sliced.length - 1].startMs + sliced[sliced.length - 1].durationMs : 0;
  return { events: sliced, durationMs };
}

export function timelineToQmkNotes(events: ReadonlyArray<TimelineEvent>, bpm: number, maxNotes: number): QmkResult {
  const clampedBpm = Math.max(20, Math.min(255, bpm || 120));
  const msPerUnit = 60000 / (clampedBpm * 64);
  const out: QmkNote[] = [];
  let truncated = false;
  for (const ev of events) {
    if (out.length >= maxNotes) {
      truncated = true;
      break;
    }
    const units = Math.max(1, Math.min(65535, Math.round(ev.durationMs / msPerUnit)));
    if (ev.isRest) {
      if (out.length > 0 && out[out.length - 1].isRest) {
        out[out.length - 1].units = Math.min(65535, out[out.length - 1].units + units);
      } else {
        out.push({ isRest: true, macro: "_REST", freqX10: 0, units });
      }
    } else {
      out.push({ isRest: false, macro: midiToQmkMacro(ev.midi), freqX10: Math.round(ev.freq * 10), units });
    }
  }
  while (out.length > 0 && out[out.length - 1].isRest) out.pop();
  return { bpm: clampedBpm, notes: out, truncated };
}

export function countQmkEntries(events: ReadonlyArray<TimelineEvent>, bpm: number): number {
  return timelineToQmkNotes(events, bpm, 100000).notes.length;
}

export function findEndMsForMaxQmkNotes(
  fullEvents: ReadonlyArray<TimelineEvent>,
  cropStartMs: number,
  bpm: number,
  targetMaxEntries: number
): number {
  const msPerUnit = 60000 / (Math.max(20, Math.min(255, bpm || 120)) * 64);
  let qmkCount = 0;
  let prevRest = false;
  let lastEndMs = cropStartMs;
  let started = false;

  for (const ev of fullEvents) {
    const evEnd = ev.startMs + ev.durationMs;
    if (evEnd <= cropStartMs + 10) continue;
    const s = Math.max(cropStartMs, ev.startMs);
    if (ev.isRest && !started) continue;
    if (ev.durationMs < 10 || evEnd - s < 10) continue;

    if (ev.isRest) {
      if (!prevRest) {
        if (qmkCount + 1 > targetMaxEntries) break;
        qmkCount++;
        prevRest = true;
      }
    } else {
      started = true;
      prevRest = false;
      if (qmkCount + 1 > targetMaxEntries) break;
      qmkCount++;
    }
    lastEndMs = evEnd;
  }
  return Math.max(cropStartMs + 100, lastEndMs + Math.min(50, msPerUnit));
}

export function generateQmkCCode(qmkData: QmkResult, rawName: string): string {
  const ident = (rawName || "custom_midi_song").replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "_$&") || "custom_midi_song";
  if (qmkData.notes.length === 0) return "// No notes selected.";
  const lines = [
    `// Generated by Moonlander MIDI Jukebox (${qmkData.notes.length} entries, ${qmkData.bpm} BPM).`,
    `// Durations use QMK 1/64-beat units (64 = 1 beat at ${qmkData.bpm} BPM).`,
    `float ${ident}[][2] = SONG(`,
  ];
  let row: string[] = [];
  qmkData.notes.forEach((n, idx) => {
    const comma = idx < qmkData.notes.length - 1 ? "," : "";
    row.push(`M__NOTE(${n.macro}, ${n.units})${comma}`);
    if (row.length === 4 || idx === qmkData.notes.length - 1) {
      lines.push("  " + row.join(" "));
      row = [];
    }
  });
  lines.push(`);`, "", `// Playback snippet:`, `// audio_set_tempo(${qmkData.bpm});`, `// PLAY_SONG(${ident});`);
  return lines.join("\n");
}

export function buildEvangelionDemoMidiBuffer(): ArrayBuffer {
  const tpq = 64;
  const seq: Array<[number, number]> = [
    [72, 64], [75, 64], [77, 48], [75, 48], [77, 32],
    [77, 32], [77, 32], [82, 32], [80, 32], [79, 16], [77, 32], [79, 64], [-1, 16],
    [79, 64], [82, 64], [84, 48], [77, 48], [75, 32],
    [82, 32], [82, 32], [79, 32], [82, 32], [82, 48], [84, 160],
  ];
  const notes: TranscribedNote[] = [];
  let tick = 0;
  for (const [pitch, dur] of seq) {
    if (pitch >= 0) {
      notes.push({
        startSec: (tick * 60) / (76 * tpq),
        durationSec: (dur * 60) / (76 * tpq),
        midi: pitch,
        amplitude: 0.85,
      });
    }
    tick += dur;
  }
  return encodeNotesToSmfBuffer(notes, 76, "A Cruel Angel's Thesis (Intro)", 52);
}

// --- Audio -> MIDI transcription helpers ---
let basicPitchModulePromise: Promise<any> | null = null;
let basicPitchInstancePromise: Promise<any> | null = null;

async function loadBasicPitchLibrary(): Promise<{ mod: any; instance: any }> {
  if (!basicPitchModulePromise) {
    basicPitchModulePromise = import("https://esm.sh/@spotify/basic-pitch@1.0.1").catch(
      () => import("https://cdn.jsdelivr.net/npm/@spotify/basic-pitch@1.0.1/+esm")
    );
  }
  const mod = await basicPitchModulePromise;
  if (!basicPitchInstancePromise) {
    const modelUrl = "https://cdn.jsdelivr.net/npm/@spotify/basic-pitch@1.0.1/model/model.json";
    basicPitchInstancePromise = Promise.resolve(new mod.BasicPitch(modelUrl));
  }
  const instance = await basicPitchInstancePromise;
  return { mod, instance };
}

async function renderMono22050Slice(
  decodedAudioBuffer: AudioBuffer,
  startSec: number,
  durSec: number,
  useMelodyBandpass: boolean
): Promise<AudioBuffer> {
  const targetRate = 22050;
  const clampedStart = Math.max(0, Math.min(decodedAudioBuffer.duration - 0.2, startSec));
  const clampedDur = Math.max(0.5, Math.min(decodedAudioBuffer.duration - clampedStart, durSec));
  const frameCount = Math.max(256, Math.ceil(clampedDur * targetRate));

  const offline = new OfflineAudioContext(1, frameCount, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decodedAudioBuffer;

  if (useMelodyBandpass) {
    const hp = offline.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 130;
    hp.Q.value = 0.707;
    const lp = offline.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 2800;
    lp.Q.value = 0.707;
    src.connect(hp);
    hp.connect(lp);
    lp.connect(offline.destination);
  } else {
    src.connect(offline.destination);
  }

  src.start(0, clampedStart, clampedDur);
  return offline.startRendering();
}

export interface YinFrame {
  readonly timeSec: number;
  readonly midi: number;
  readonly clarity: number;
  readonly rms: number;
}

export interface YinData {
  readonly hopSec: number;
  readonly frames: YinFrame[];
}

function runYinPitchFrames(monoBuffer: AudioBuffer): YinData {
  const samples = monoBuffer.getChannelData(0);
  const sr = monoBuffer.sampleRate;
  const windowSize = 1024;
  const halfWin = 512;
  const minTau = Math.floor(sr / 1800);
  const maxTau = Math.min(halfWin - 1, Math.floor(sr / 95));
  const hop = 256;

  let maxAbs = 0.0001;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }

  const cmndf = new Float32Array(maxTau + 1);
  const frames: YinFrame[] = [];

  for (let offset = 0; offset + windowSize < samples.length; offset += hop) {
    let energy = 0;
    for (let i = 0; i < windowSize; i++) {
      const v = samples[offset + i] / maxAbs;
      energy += v * v;
    }
    const rms = Math.sqrt(energy / windowSize);
    const timeSec = offset / sr;
    if (rms < 0.025) {
      frames.push({ timeSec, midi: -1, clarity: 0, rms });
      continue;
    }

    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0;
      for (let i = 0; i < halfWin; i++) {
        const d = samples[offset + i] - samples[offset + i + tau];
        sum += d * d;
      }
      runningSum += sum;
      cmndf[tau] = runningSum > 0 ? (sum * tau) / runningSum : 1;
    }

    let bestTau = -1;
    let minVal = 1.0;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmndf[tau] < 0.35) {
        while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
        bestTau = tau;
        minVal = cmndf[tau];
        break;
      }
      if (cmndf[tau] < minVal) {
        minVal = cmndf[tau];
        bestTau = tau;
      }
    }

    if (bestTau > 0 && minVal < 0.55) {
      let refinedTau = bestTau;
      if (bestTau > 1 && bestTau < maxTau) {
        const s0 = cmndf[bestTau - 1];
        const s1 = cmndf[bestTau];
        const s2 = cmndf[bestTau + 1];
        const denom = 2 * s1 - s2 - s0;
        if (Math.abs(denom) > 1e-6) refinedTau = bestTau + (s2 - s0) / (2 * denom);
      }
      const midi = freqToMidi(sr / refinedTau);
      frames.push({ timeSec, midi, clarity: Math.max(0, 1 - minVal), rms });
    } else {
      frames.push({ timeSec, midi: -1, clarity: 0, rms });
    }
  }
  return { hopSec: hop / sr, frames };
}

export function yinFramesToNotes(
  yinData: YinData,
  clarityThreshold: number,
  onsetSensitivity: number,
  minNoteMs: number
): TranscribedNote[] {
  const { hopSec, frames } = yinData;
  if (!frames.length) return [];

  const smoothed = frames.map((f, i) => {
    if (f.midi < 0 || f.clarity < clarityThreshold) return -1;
    const p0 = frames[i - 1]?.clarity >= clarityThreshold ? frames[i - 1].midi : f.midi;
    const p1 = f.midi;
    const p2 = frames[i + 1]?.clarity >= clarityThreshold ? frames[i + 1].midi : f.midi;
    return [p0, p1, p2].sort((a, b) => a - b)[1];
  });

  const notes: TranscribedNote[] = [];
  let cur: { startSec: number; durationSec: number; midi: number; amplitude: number } | null = null;
  const rmsJumpFactor = 1.9 - onsetSensitivity * 0.7;

  for (let i = 0; i < frames.length; i++) {
    const m = smoothed[i];
    const f = frames[i];
    const prevRms = i > 0 ? frames[i - 1].rms : f.rms;
    const isReattack = cur && m === cur.midi && prevRms > 0.01 && f.rms / prevRms > rmsJumpFactor;

    if (m < 0) {
      if (cur) {
        notes.push(cur);
        cur = null;
      }
    } else if (!cur || cur.midi !== m || isReattack) {
      if (cur) notes.push(cur);
      cur = { startSec: f.timeSec, durationSec: hopSec, midi: m, amplitude: Math.min(1, f.rms * 2.2) };
    } else {
      cur.durationSec = f.timeSec + hopSec - cur.startSec;
      if (f.rms * 2.2 > cur.amplitude) cur.amplitude = Math.min(1, f.rms * 2.2);
    }
  }
  if (cur) notes.push(cur);

  const minSec = minNoteMs / 1000;
  return notes.filter((n) => n.durationSec >= minSec);
}

export function extractNotesFromTranscription(
  cached: CachedTranscription,
  onset: number,
  frame: number,
  minLenMs: number
): Effect.Effect<TranscribedNote[], MidiAudioError> {
  return Effect.tryPromise({
    try: async () => {
      if (cached.engine === "yin") {
        return yinFramesToNotes(cached.rawData as YinData, Math.max(0.25, frame), onset, minLenMs);
      }
      const { mod } = await loadBasicPitchLibrary();
      const raw = cached.rawData as { frames: number[][]; onsets: number[][]; contours: number[][] };
      const minNoteFrames = Math.max(2, Math.round(minLenMs / 11.6));
      const notesRaw = mod.outputToNotesPoly(raw.frames, raw.onsets, onset, frame, minNoteFrames, true, null, null, true);
      const timeRaw = mod.noteFramesToTime(notesRaw);
      return (timeRaw as Array<{ startTimeSeconds: number; durationSeconds: number; pitchMidi: number; amplitude?: number }>).map(
        (n) => ({
          startSec: n.startTimeSeconds,
          durationSec: n.durationSeconds,
          midi: n.pitchMidi,
          amplitude: n.amplitude ?? 0.8,
        })
      );
    },
    catch: (cause) =>
      new MidiAudioError({
        message: cause instanceof Error ? cause.message : "Failed to extract MIDI notes from transcription",
        cause,
      }),
  });
}

export function transcribeAudioEffect(
  decodedAudioBuffer: AudioBuffer,
  filename: string,
  opts: {
    readonly engine: "basicPitch" | "yin";
    readonly filterMode: "melody" | "raw";
    readonly startSec: number;
    readonly durSec: number;
  },
  onProgress: (pct: number, status: string) => void = () => {}
): Effect.Effect<CachedTranscription, MidiAudioError> {
  return Effect.tryPromise({
    try: async () => {
      onProgress(8, `Preparing 22.05kHz mono slice (${opts.startSec.toFixed(1)}s, ${opts.durSec.toFixed(1)}s)...`);
      const mono = await renderMono22050Slice(
        decodedAudioBuffer,
        opts.startSec,
        opts.durSec,
        opts.filterMode === "melody"
      );

      if (opts.engine === "yin") {
        onProgress(35, "Running offline YIN pitch tracker...");
        const yinData = runYinPitchFrames(mono);
        onProgress(100, `YIN analysis complete (${yinData.frames.length} frames).`);
        return { engine: "yin" as const, filename, filterMode: opts.filterMode, rawData: yinData };
      }

      onProgress(15, "Loading Spotify Basic Pitch neural model from CDN...");
      const { instance } = await loadBasicPitchLibrary();
      onProgress(28, "Running Basic Pitch inference (in-browser)...");
      const frames: number[][] = [];
      const onsets: number[][] = [];
      const contours: number[][] = [];
      await instance.evaluateModel(
        mono,
        (f: number[][], o: number[][], c: number[][]) => {
          frames.push(...f);
          onsets.push(...o);
          contours.push(...c);
        },
        (p: number) => {
          onProgress(28 + Math.round(p * 68), `Neural transcription ${Math.round(p * 100)}%...`);
        }
      );
      onProgress(100, `Basic Pitch complete (${frames.length} frames).`);
      return { engine: "basicPitch" as const, filename, filterMode: opts.filterMode, rawData: { frames, onsets, contours } };
    },
    catch: (cause) =>
      new MidiAudioError({
        message: cause instanceof Error ? cause.message : "Audio transcription failed",
        cause,
      }),
  });
}

// --- WebAudio Synth Service ---
export interface AudioSynthShape {
  readonly decodeAudio: (arrayBuffer: ArrayBuffer) => Effect.Effect<AudioBuffer, MidiAudioError>;
  readonly playPcTone: (freqHz: number, durationMs: number, volume: number) => Effect.Effect<void>;
  readonly stopPcTone: () => Effect.Effect<void>;
  readonly auditionClip: (buf: AudioBuffer, startSec: number, durSec: number, volume: number) => Effect.Effect<void>;
  readonly stopAudition: () => Effect.Effect<void>;
}

export class AudioSynthService extends Context.Service<AudioSynthService, AudioSynthShape>()(
  "studio/AudioSynthService"
) {}

export const AudioSynthLive = Layer.sync(AudioSynthService, () => {
  let audioCtx: AudioContext | null = null;
  let activeOsc: OscillatorNode | null = null;
  let activeGain: GainNode | null = null;
  let auditionSource: AudioBufferSourceNode | null = null;

  function ensureCtx(): AudioContext {
    if (!audioCtx) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === "suspended") void audioCtx.resume();
    return audioCtx;
  }

  function stopPcToneSync(): void {
    if (activeOsc) {
      try {
        activeOsc.stop();
        activeOsc.disconnect();
      } catch {}
      activeOsc = null;
    }
    if (activeGain) {
      try {
        activeGain.disconnect();
      } catch {}
      activeGain = null;
    }
  }

  function stopAuditionSync(): void {
    if (auditionSource) {
      try {
        auditionSource.stop();
        auditionSource.disconnect();
      } catch {}
      auditionSource = null;
    }
  }

  return {
    decodeAudio: (arrayBuffer) =>
      Effect.tryPromise({
        try: () => ensureCtx().decodeAudioData(arrayBuffer.slice(0)),
        catch: (cause) =>
          new MidiAudioError({
            message: cause instanceof Error ? cause.message : "Could not decode audio file",
            cause,
          }),
      }),
    playPcTone: (freqHz, durationMs, volume) =>
      Effect.sync(() => {
        stopPcToneSync();
        if (freqHz <= 0 || durationMs <= 0) return;
        const ctx = ensureCtx();
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.setValueAtTime(freqHz, now);
        const vol = Math.max(0.001, volume);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(vol, now + 0.005);
        const durSec = Math.max(0.015, durationMs / 1000);
        gain.gain.setValueAtTime(vol, now + Math.max(0.006, durSec - 0.008));
        gain.gain.exponentialRampToValueAtTime(0.0001, now + durSec);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + durSec + 0.01);
        activeOsc = osc;
        activeGain = gain;
      }),
    stopPcTone: () => Effect.sync(stopPcToneSync),
    auditionClip: (buf, startSec, durSec, volume) =>
      Effect.sync(() => {
        stopAuditionSync();
        const ctx = ensureCtx();
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const gain = ctx.createGain();
        gain.gain.value = Math.max(0.05, Math.min(0.8, volume * 3));
        src.connect(gain);
        gain.connect(ctx.destination);
        src.onended = () => {
          if (auditionSource === src) auditionSource = null;
        };
        const s = Math.max(0, Math.min(buf.duration - 0.2, startSec));
        const d = Math.max(0.5, Math.min(buf.duration - s, durSec));
        src.start(0, s, d);
        auditionSource = src;
      }),
    stopAudition: () => Effect.sync(stopAuditionSync),
  };
});
