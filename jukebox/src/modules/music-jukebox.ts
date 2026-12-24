export interface MusicJukeboxHandle {
  getFirmwareInfo(): { connected: boolean; protocolVer: number; flashKb: number };
  rebootToBootloader(): Promise<boolean>;
}

export function initMusicJukebox(): MusicJukeboxHandle {
return (() => {
  "use strict";

  // --- Constants: ZSA Moonlander Raw HID + Jukebox v6 wire protocol ---
  const ZSA_VID = 0x3297;
  const RAW_USAGE_PAGE = 0xFF60;
  const RAW_USAGE_ID = 0x61;
  const RAW_EPSIZE = 32;

  const MAGIC_0 = 0xAE;
  const MAGIC_1 = 0x56;
  const CMD_PING       = 0x01;
  const CMD_TONE       = 0x02;
  const CMD_STOP       = 0x03;
  const CMD_BUF_CLEAR  = 0x04;
  const CMD_BUF_APPEND = 0x05;
  const CMD_BUF_PLAY   = 0x06;
  const CMD_SLOT_SAVE  = 0x07;
  const CMD_SLOT_PLAY  = 0x08;
  const CMD_SLOT_CLEAR = 0x09;
  const CMD_SLOT_INFO  = 0x0A;
  const CMD_SLOT_SWAP  = 0x0B;
  const CMD_SLOT_READ  = 0x0C;
  const CMD_BOOTLOADER = 0x0D;

  const MAX_SLOTS_UI = 10;
  const SLOT_MAX_NOTES_DEFAULT = 252;

  const QMK_PITCH_NAMES = ["C", "DF", "D", "EF", "E", "F", "GF", "G", "AF", "A", "BF", "B"];
  const DISPLAY_PITCH_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

  const GM_INSTRUMENTS = [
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
    "Guitar Fret Noise","Breath Noise","Seashore","Bird Tweet","Telephone Ring","Helicopter","Applause","Gunshot"
  ];

  // --- Utilities ---
  function midiToFreq(midi: number) {
    return 440.0 * Math.pow(2, (midi - 69) / 12);
  }

  function freqToMidi(freq: number) {
    return Math.round(69 + 12 * Math.log2(freq / 440.0));
  }

  function midiToDisplayName(midi: number) {
    const clamped = Math.max(0, Math.min(127, Math.round(midi)));
    const oct = Math.floor(clamped / 12) - 1;
    return DISPLAY_PITCH_NAMES[clamped % 12] + oct;
  }

  function midiToQmkMacro(midi: number) {
    let n = Math.round(midi);
    while (n < 12) n += 12;
    while (n > 119) n -= 12;
    const oct = Math.floor(n / 12) - 1;
    return "_" + QMK_PITCH_NAMES[n % 12] + oct;
  }

  function formatTime(ms: number) {
    const totalSec = Math.max(0, ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = (totalSec % 60).toFixed(1).padStart(4, "0");
    return `${min}:${sec}`;
  }

  function slotKeyLabel(slotIdx: number) {
    return slotIdx === 9 ? "0" : String(slotIdx + 1);
  }

  function writeVarLen(v: number) {
    let val = Math.max(0, Math.round(v));
    const out = [val & 0x7F];
    while ((val >>>= 7) > 0) out.unshift((val & 0x7F) | 0x80);
    return out;
  }

  // --- Standard MIDI File (.mid) Encoder ---
  function encodeNotesToSmfBuffer(noteList: any[], bpm = 120, trackTitle = "Transcribed Audio", program = 80) {
    const tpq = 480;
    const secToTick = (sec: number) => Math.max(0, Math.round((sec * bpm * tpq) / 60));
    const midiEvents: any[] = [];

    for (const n of noteList) {
      const m = Math.max(12, Math.min(119, Math.round(n.midi)));
      const sTick = secToTick(n.startSec);
      const eTick = Math.max(sTick + 12, secToTick(n.startSec + n.durationSec));
      const vel = Math.max(20, Math.min(127, Math.round((n.amplitude ?? 0.8) * 127)));
      midiEvents.push({ tick: sTick, type: "on", midi: m, vel });
      midiEvents.push({ tick: eTick, type: "off", midi: m, vel: 0 });
    }

    midiEvents.sort((a, b) => a.tick - b.tick || (a.type === "off" ? -1 : 1) - (b.type === "off" ? -1 : 1));

    const trk = [];
    const safeTitle = (trackTitle || "Transcribed").replace(/[^\x20-\x7E]/g, "").slice(0, 48) || "Transcribed";
    trk.push(0x00, 0xFF, 0x03, safeTitle.length, ...[...safeTitle].map((c) => c.charCodeAt(0)));
    const us = Math.round(60000000 / Math.max(20, Math.min(255, bpm)));
    trk.push(0x00, 0xFF, 0x51, 0x03, (us >> 16) & 0xFF, (us >> 8) & 0xFF, us & 0xFF);
    trk.push(0x00, 0xC0, program & 0x7F);

    let lastTick = 0;
    for (const ev of midiEvents) {
      const delta = Math.max(0, ev.tick - lastTick);
      lastTick = ev.tick;
      trk.push(...writeVarLen(delta), ev.type === "on" ? 0x90 : 0x80, ev.midi, ev.vel);
    }
    trk.push(0x00, 0xFF, 0x2F, 0x00);

    const out = new Uint8Array(14 + 8 + trk.length);
    const dv = new DataView(out.buffer);
    out.set([0x4D, 0x54, 0x68, 0x64], 0);
    dv.setUint32(4, 6, false);
    dv.setUint16(8, 0, false);
    dv.setUint16(10, 1, false);
    dv.setUint16(12, tpq, false);
    out.set([0x4D, 0x54, 0x72, 0x6B], 14);
    dv.setUint32(18, trk.length, false);
    out.set(trk, 22);
    return out.buffer;
  }

  // --- Pure-JS Standard MIDI File (.mid) Binary Parser ---
  function parseMidiFile(arrayBuffer: ArrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    let pos = 0;

    function readAscii(len: number) {
      let s = "";
      for (let i = 0; i < len && pos + i < bytes.length; i++) {
        s += String.fromCharCode(bytes[pos + i]);
      }
      pos += len;
      return s;
    }

    function readVarLen(endPos: number) {
      let value = 0;
      let count = 0;
      while (pos < endPos && count < 4) {
        const b = bytes[pos++];
        value = (value << 7) | (b & 0x7F);
        count++;
        if ((b & 0x80) === 0) break;
      }
      return value;
    }

    if (bytes.length < 14 || readAscii(4) !== "MThd") {
      throw new Error("Not a valid Standard MIDI File (missing MThd header).");
    }
    const hdrLen = view.getUint32(pos, false); pos += 4;
    const format = view.getUint16(pos, false);
    const numTracks = view.getUint16(pos + 2, false);
    const division = view.getUint16(pos + 4, false);
    pos += hdrLen;

    let ticksPerBeat = 480;
    if ((division & 0x8000) === 0) {
      ticksPerBeat = division || 480;
    } else {
      const fps = 256 - (division >> 8);
      const subFrames = division & 0xFF;
      ticksPerBeat = Math.max(1, Math.round((fps * subFrames) / 2));
    }

    const tempoChanges = [{ tick: 0, usPerBeat: 500000 }];
    const rawTracks: any[] = [];

    for (let t = 0; t < numTracks && pos + 8 <= bytes.length; t++) {
      const chunkId = readAscii(4);
      const chunkLen = view.getUint32(pos, false); pos += 4;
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
      const openNotes = new Map();
      const notes = [];
      const channelsUsed = new Set();

      while (pos < trackEnd) {
        const delta = readVarLen(trackEnd);
        tick += delta;
        if (pos >= trackEnd) break;

        let status = bytes[pos];
        if (status < 0x80) {
          if (!runningStatus) { pos++; continue; }
          status = runningStatus;
        } else {
          pos++;
          if (status < 0xF0) runningStatus = status;
          else if (status === 0xF0 || status === 0xF7) runningStatus = 0;
        }

        const type = status & 0xF0;
        const ch = status & 0x0F;

        if (type === 0x90 || type === 0x80) {
          const pitch = bytes[pos++] ?? 0;
          const vel = bytes[pos++] ?? 0;
          const key = (ch << 8) | pitch;
          channelsUsed.add(ch);
          if (type === 0x90 && vel > 0) {
            let stack = openNotes.get(key);
            if (!stack) { stack = []; openNotes.set(key, stack); }
            stack.push({ startTick: tick, vel });
          } else {
            const stack = openNotes.get(key);
            if (stack && stack.length > 0) {
              const started = stack.shift();
              if (tick > started.startTick) {
                notes.push({ startTick: started.startTick, endTick: tick, midi: pitch, vel: started.vel, channel: ch });
              }
            }
          }
        } else if (type === 0xA0 || type === 0xB0 || type === 0xE0) {
          pos += 2;
        } else if (type === 0xC0) {
          const prog = bytes[pos++] ?? 0;
          if (program < 0) program = prog;
          channelsUsed.add(ch);
        } else if (type === 0xD0) {
          pos += 1;
        } else if (status === 0xFF) {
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
        } else if (status === 0xF0 || status === 0xF7) {
          const sysexLen = readVarLen(trackEnd);
          pos = Math.min(trackEnd, pos + sysexLen);
        } else {
          pos++;
        }
      }

      for (const [key, stack] of openNotes.entries()) {
        const pitch = key & 0x7F;
        const ch = key >> 8;
        for (const s of stack) {
          if (tick > s.startTick) {
            notes.push({ startTick: s.startTick, endTick: tick, midi: pitch, vel: s.vel, channel: ch });
          }
        }
      }

      if (notes.length > 0) {
        if (format === 0 && channelsUsed.size > 1) {
          const byCh = new Map();
          for (const n of notes) {
            if (!byCh.has(n.channel)) byCh.set(n.channel, []);
            byCh.get(n.channel).push(n);
          }
          for (const [ch, chNotes] of byCh.entries()) {
            rawTracks.push({
              index: rawTracks.length,
              name: trackName ? `${trackName} (Ch ${ch + 1})` : `Channel ${ch + 1}`,
              instrument: ch === 9 ? "Percussion / Drums" : (GM_INSTRUMENTS[program] || instrumentName || ""),
              isDrums: ch === 9,
              notes: chNotes
            });
          }
        } else {
          const onlyDrums = channelsUsed.size > 0 && [...channelsUsed].every((c) => c === 9);
          rawTracks.push({
            index: rawTracks.length,
            name: trackName || instrumentName || `Track ${t + 1}`,
            instrument: onlyDrums ? "Percussion / Drums" : (GM_INSTRUMENTS[program] || instrumentName || ""),
            isDrums: onlyDrums,
            notes
          });
        }
      }
      pos = trackEnd;
    }

    tempoChanges.sort((a, b) => a.tick - b.tick);
    const tempoSegments: Array<{ tick: number; baseMs: number; usPerBeat: number }> = [];
    let accMs = 0, lastTick = 0, curUsPerBeat = 500000;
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

    function tickToMs(tick: number) {
      let seg = tempoSegments[0];
      for (let i = 1; i < tempoSegments.length; i++) {
        if (tempoSegments[i].tick <= tick) seg = tempoSegments[i];
        else break;
      }
      return seg.baseMs + ((tick - seg.tick) * seg.usPerBeat) / (ticksPerBeat * 1000);
    }

    let totalDurationMs = 0;
    for (const tr of rawTracks) {
      tr.notes.sort((a: any, b: any) => a.startTick - b.startTick || b.midi - a.midi);
      let minPitch = 127, maxPitch = 0, pitchSum = 0, overlapCount = 0, maxEndSoFar = -1;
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
      if (tr.isDrums) { tr.melodyScore = -999; continue; }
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

  // --- Audio (.mp3 / .wav / .ogg) -> MIDI Engines ---
  let basicPitchModulePromise: Promise<any> | null = null;
  let basicPitchInstancePromise: Promise<any> | null = null;

  async function loadBasicPitchLibrary(): Promise<{ mod: any; instance: any }> {
    if (!basicPitchModulePromise) {
      basicPitchModulePromise = import("https://esm.sh/@spotify/basic-pitch@1.0.1")
        .catch(() => import("https://cdn.jsdelivr.net/npm/@spotify/basic-pitch@1.0.1/+esm"));
    }
    const mod = await basicPitchModulePromise;
    if (!basicPitchInstancePromise) {
      const modelUrl = "https://cdn.jsdelivr.net/npm/@spotify/basic-pitch@1.0.1/model/model.json";
      basicPitchInstancePromise = Promise.resolve(new mod.BasicPitch(modelUrl));
    }
    const instance = await basicPitchInstancePromise;
    return { mod, instance };
  }

  async function renderMono22050Slice(decodedAudioBuffer: AudioBuffer, startSec: number, durSec: number, useMelodyBandpass: boolean) {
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
    return await offline.startRendering();
  }

  function runYinPitchFrames(monoBuffer: AudioBuffer) {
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
    const frames = [];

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

      let bestTau = -1, minVal = 1.0;
      for (let tau = minTau; tau <= maxTau; tau++) {
        if (cmndf[tau] < 0.35) {
          while (tau + 1 <= maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
          bestTau = tau;
          minVal = cmndf[tau];
          break;
        }
        if (cmndf[tau] < minVal) { minVal = cmndf[tau]; bestTau = tau; }
      }

      if (bestTau > 0 && minVal < 0.55) {
        let refinedTau = bestTau;
        if (bestTau > 1 && bestTau < maxTau) {
          const s0 = cmndf[bestTau - 1], s1 = cmndf[bestTau], s2 = cmndf[bestTau + 1];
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

  function yinFramesToNotes(yinData: any, clarityThreshold: number, onsetSensitivity: number, minNoteMs: number) {
    const { hopSec, frames } = yinData;
    if (!frames.length) return [];

    const smoothed = frames.map((f: any, i: number) => {
      if (f.midi < 0 || f.clarity < clarityThreshold) return -1;
      const p0 = frames[i - 1]?.clarity >= clarityThreshold ? frames[i - 1].midi : f.midi;
      const p1 = f.midi;
      const p2 = frames[i + 1]?.clarity >= clarityThreshold ? frames[i + 1].midi : f.midi;
      return [p0, p1, p2].sort((a, b) => a - b)[1];
    });

    const notes = [];
    let cur = null;
    const rmsJumpFactor = 1.9 - onsetSensitivity * 0.7;

    for (let i = 0; i < frames.length; i++) {
      const m = smoothed[i];
      const f = frames[i];
      const prevRms = i > 0 ? frames[i - 1].rms : f.rms;
      const isReattack = cur && m === cur.midi && prevRms > 0.01 && (f.rms / prevRms) > rmsJumpFactor;

      if (m < 0) {
        if (cur) { notes.push(cur); cur = null; }
      } else if (!cur || cur.midi !== m || isReattack) {
        if (cur) notes.push(cur);
        cur = { startSec: f.timeSec, durationSec: hopSec, midi: m, amplitude: Math.min(1, f.rms * 2.2) };
      } else {
        cur.durationSec = (f.timeSec + hopSec) - cur.startSec;
        if (f.rms * 2.2 > cur.amplitude) cur.amplitude = Math.min(1, f.rms * 2.2);
      }
    }
    if (cur) notes.push(cur);

    const minSec = minNoteMs / 1000;
    return notes.filter((n) => n.durationSec >= minSec);
  }

  // --- Monophonic Melody Extractor + Cropper ---
  function buildFullMonophonicTimeline(midiData: any, selectedTrackIndices: Set<number>, opts: any) {
    const { includeDrums, polyMode, manualOctave, autoOctave, speedMult, repeatGapMs } = opts;

    const pool: any[] = [];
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

    let monoNotes: any[] = [];
    if (polyMode === "topOnset") {
      const active: any[] = [];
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
      const active: any[] = [];

      for (let i = 0; i < times.length - 1; i++) {
        const t0 = times[i], t1 = times[i + 1];
        if (t1 - t0 < 4) continue;

        while (pIdx < pool.length && pool[pIdx].startMs <= t0 + 0.2) {
          active.push({ ...pool[pIdx], fresh: true });
          pIdx++;
        }
        for (let k = active.length - 1; k >= 0; k--) {
          if (active[k].endMs <= t0 + 0.2) active.splice(k, 1);
        }
        if (active.length === 0) continue;

        if (polyMode === "arpeggio" && active.length > 1 && (t1 - t0) >= 55) {
          const uniquePitches = [...new Set(active.map((a) => a.midi))].sort((a, b) => a - b);
          let cursor = t0, stepIdx = 0;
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

    const events: any[] = [];
    let cursorMs = 0;
    if (monoNotes.length > 0 && monoNotes[0].startMs > 0) {
      const leadTrim = monoNotes[0].startMs;
      for (const n of monoNotes) { n.startMs -= leadTrim; n.endMs -= leadTrim; }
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
      if (repeatGapMs > 0 && next && (next.midi + totalOctShift * 12) === shiftedMidi && (next.startMs - endMs) < repeatGapMs) {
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

  function cropTimelineEvents(fullEvents: any[], cropStartMs: number, cropEndMs: number) {
    const sliced: any[] = [];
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
          durationMs: e - s
        });
      }
    }
    // Trim leading & trailing rests inside the crop window so playback starts/ends cleanly
    while (sliced.length > 0 && sliced[0].isRest) sliced.shift();
    while (sliced.length > 0 && sliced[sliced.length - 1].isRest) sliced.pop();
    if (sliced.length > 0 && sliced[0].startMs > 0) {
      const shift = sliced[0].startMs;
      for (const ev of sliced) ev.startMs -= shift;
    }
    const durationMs = sliced.length ? sliced[sliced.length - 1].startMs + sliced[sliced.length - 1].durationMs : 0;
    return { events: sliced, durationMs };
  }

  function timelineToQmkNotes(events: any[], bpm: number, maxNotes: number) {
    const clampedBpm = Math.max(20, Math.min(255, bpm || 120));
    const msPerUnit = 60000 / (clampedBpm * 64);
    const out: any[] = [];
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

  function countQmkEntries(events: any[], bpm: number) {
    return timelineToQmkNotes(events, bpm, 100000).notes.length;
  }

  function findEndMsForMaxQmkNotes(fullEvents: any[], cropStartMs: number, bpm: number, targetMaxEntries: number) {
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
    return Math.max(cropStartMs + 0.1 * 1000, lastEndMs + Math.min(50, msPerUnit));
  }

  function generateQmkCCode(qmkData: any, rawName: string) {
    const ident = (rawName || "custom_midi_song").replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "_$&") || "custom_midi_song";
    if (qmkData.notes.length === 0) return "// No notes selected.";
    const lines = [
      `// Generated by Moonlander MIDI Jukebox (${qmkData.notes.length} entries, ${qmkData.bpm} BPM).`,
      `// Durations use QMK 1/64-beat units (64 = 1 beat at ${qmkData.bpm} BPM).`,
      `float ${ident}[][2] = SONG(`
    ];
    let row: string[] = [];
    qmkData.notes.forEach((n: any, idx: number) => {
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

  function buildEvangelionDemoMidiBuffer() {
    const tpq = 64;
    const seq = [
      [72, 64], [75, 64], [77, 48], [75, 48], [77, 32],
      [77, 32], [77, 32], [82, 32], [80, 32], [79, 16], [77, 32], [79, 64], [-1, 16],
      [79, 64], [82, 64], [84, 48], [77, 48], [75, 32],
      [82, 32], [82, 32], [79, 32], [82, 32], [82, 48], [84, 160]
    ];
    const notes = [];
    let tick = 0;
    for (const [pitch, dur] of seq) {
      if (pitch >= 0) {
        notes.push({
          startSec: (tick * 60) / (76 * tpq),
          durationSec: (dur * 60) / (76 * tpq),
          midi: pitch,
          amplitude: 0.85
        });
      }
      tick += dur;
    }
    return encodeNotesToSmfBuffer(notes, 76, "A Cruel Angel's Thesis (Intro)", 52);
  }

  // --- UI & Playback State ---
  let currentMidi: any = null;
  let selectedTracks = new Set<number>();
  let fullTimeline: { events: any[]; totalMs: number; effectiveOctaveShift: number; baseBpm: number } = { events: [], totalMs: 0, effectiveOctaveShift: 0, baseBpm: 120 };
  let croppedTimeline: { events: any[]; durationMs: number } = { events: [], durationMs: 0 };
  let currentQmk: { bpm: number; notes: any[]; truncated: boolean } = { bpm: 120, notes: [], truncated: false };
  let slotQmk: { bpm: number; notes: any[]; truncated: boolean } = { bpm: 120, notes: [], truncated: false };
  let totalCroppedQmkEntries = 0;

  let cropStartMs = 0;
  let cropEndMs = 0;
  let lastPlayheadFullMs = 0;
  let dragMode: "start" | "end" | null = null;
  let swapSourceSlot: number | null = null;
  let dragSourceSlot: number | null = null;

  // Audio -> MIDI state
  let loadedAudioBuffer: AudioBuffer | null = null;
  let loadedAudioBaseName = "transcribed_audio";
  let auditionSource: AudioBufferSourceNode | null = null;
  let cachedBasicPitch: any = null;
  let cachedYin: any = null;
  let lastTranscribedSmf: ArrayBuffer | null = null;

  // WebHID & Persistent Slots state
  let hidDevice: HIDDevice | null = null;
  let firmwareProtocolVer = 0;
  let firmwareFlashKb = 0;
  let activeSlotCount = MAX_SLOTS_UI;
  let slotMaxNotes = SLOT_MAX_NOTES_DEFAULT;
  let slotsState = Array.from({ length: MAX_SLOTS_UI }, (_, i) => ({
    index: i, valid: false, noteCount: 0, bpm: 120, loop: false, title: ""
  }));
  let pingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSlotRead: { slotIdx: number; startIdx: number; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  let pendingSlotSaveAck: { slotIdx: number; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  let pendingSlotInfo: { slotIdx: number; resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  let pendingBootloaderAck: { resolve: () => void; timer: ReturnType<typeof setTimeout> } | null = null;
  let slotRefreshGen = 0;
  let slotsBusy = false;

  let audioCtx: AudioContext | null = null;
  let activeOsc: OscillatorNode | null = null;
  let activeGain: GainNode | null = null;

  let playbackState: {
    active: boolean;
    mode: string;
    startTimePerf: number;
    offsetMs: number;
    eventIdx: number;
    timerId: ReturnType<typeof setTimeout> | null;
    rafId: number | null;
  } = {
    active: false,
    mode: "idle",
    startTimePerf: 0,
    offsetMs: 0,
    eventIdx: 0,
    timerId: null,
    rafId: null
  };

  // --- DOM References ---
  const el = (id: string): any => document.getElementById(id);
  const envBanner = el("envBanner");
  const hidStatus = el("hidStatus");
  const btnConnect = el("btnConnect");
  const btnDemo = el("btnDemo");
  const dropzone = el("dropzone");
  const fileInput = el("fileInput");
  const fileSummary = el("fileSummary");
  const audioBox = el("audioBox");
  const btnAuditionAudio = el("btnAuditionAudio");
  const btnTranscribe = el("btnTranscribe");
  const btnDownloadMid = el("btnDownloadMid");
  const selAudioEngine = el("selAudioEngine");
  const selAudioFilter = el("selAudioFilter");
  const rngClipStart = el("rngClipStart");
  const lblClipStart = el("lblClipStart");
  const rngClipDur = el("rngClipDur");
  const lblClipDur = el("lblClipDur");
  const rngOnset = el("rngOnset");
  const lblOnset = el("lblOnset");
  const rngFrame = el("rngFrame");
  const lblFrame = el("lblFrame");
  const rngMinNote = el("rngMinNote");
  const lblMinNote = el("lblMinNote");
  const audioProgressWrap = el("audioProgressWrap");
  const audioProgressBar = el("audioProgressBar");
  const audioStatus = el("audioStatus");
  const trackList = el("trackList");
  const chkIncludeDrums = el("chkIncludeDrums");
  const selPolyMode = el("selPolyMode");
  const rngOctave = el("rngOctave");
  const lblOctave = el("lblOctave");
  const rngSpeed = el("rngSpeed");
  const lblSpeed = el("lblSpeed");
  const rngGap = el("rngGap");
  const lblGap = el("lblGap");
  const numMaxNotes = el("numMaxNotes");
  const chkAutoOctave = el("chkAutoOctave");
  const chkLoop = el("chkLoop");
  const chkAlsoPcAudio = el("chkAlsoPcAudio");
  const convStats = el("convStats");
  const canvas = el("roll");
  const ctx2d = canvas.getContext("2d");
  const cropFitBadge = el("cropFitBadge");
  const nowPlayingNote = el("nowPlayingNote");
  const rngCropStart = el("rngCropStart");
  const numCropStart = el("numCropStart");
  const rngCropEnd = el("rngCropEnd");
  const numCropEnd = el("numCropEnd");
  const btnCropSetStart = el("btnCropSetStart");
  const btnCropSetEnd = el("btnCropSetEnd");
  const btnCropFitSlot = el("btnCropFitSlot");
  const btnCropReset = el("btnCropReset");
  const timeReadout = el("timeReadout");
  const modeReadout = el("modeReadout");
  const btnPcPlay = el("btnPcPlay");
  const btnUsbUpload = el("btnUsbUpload");
  const btnUsbStream = el("btnUsbStream");
  const btnStop = el("btnStop");
  const btnDownloadCroppedMid = el("btnDownloadCroppedMid");
  const rngVolume = el("rngVolume");
  const txtSlotTag = el("txtSlotTag");
  const btnExportSlots = el("btnExportSlots");
  const btnImportSlots = el("btnImportSlots");
  const slotsImportInput = el("slotsImportInput");
  const flashInfoBadge = el("flashInfoBadge");
  const swapBanner = el("swapBanner");
  const swapBannerText = el("swapBannerText");
  const btnCancelSwap = el("btnCancelSwap");
  const slotsGrid = el("slotsGrid");
  const txtSongName = el("txtSongName");
  const btnCopyC = el("btnCopyC");
  const btnDownloadH = el("btnDownloadH");
  const cOutput = el("cOutput");

  function checkEnvironment() {
    const warnings = [];
    if (location.protocol === "file:") {
      warnings.push("Opened via <code>file://</code> â€” Chromium may block WebHID permissions on file URLs. Double-click <code>jukebox/jukebox.cmd</code> to open on <code>http://localhost:8765</code>.");
    }
    if (!("hid" in navigator)) {
      warnings.push("<code>navigator.hid</code> (WebHID) is unavailable in this browser. Use Chrome/Edge, or in Brave enable <code>brave://settings/content/hidDevices</code>.");
      btnConnect.disabled = true;
    }
    if (warnings.length > 0) {
      envBanner.innerHTML = warnings.join("<br/>");
      envBanner.style.display = "block";
    }
  }

  // --- Persistent Slots UI (supports 4 or 10 slots, click-to-swap & drag-to-swap) ---
  function renderSlotsGrid() {
    slotsGrid.innerHTML = "";
    const hasHid = Boolean(hidDevice && hidDevice.opened);
    const supportsSlots = firmwareProtocolVer >= 2;
    const supportsSwap = firmwareProtocolVer >= 4;
    const supportsRead = firmwareProtocolVer >= 5;
    const hasSlotNotes = slotQmk.notes.length > 0;
    const countToRender = supportsSlots ? activeSlotCount : MAX_SLOTS_UI;

    if (swapSourceSlot !== null && (!hasHid || !supportsSwap || slotsBusy || swapSourceSlot >= countToRender)) {
      swapSourceSlot = null;
    }

    if (swapSourceSlot !== null) {
      const srcName = slotsState[swapSourceSlot]?.valid
        ? `"${slotsState[swapSourceSlot].title || `slot_${swapSourceSlot + 1}`}"`
        : "empty";
      swapBannerText.textContent = `Swapping Slot ${swapSourceSlot + 1} (${srcName}) â€” click "Swap Here" on any other slot.`;
      swapBanner.style.display = "flex";
    } else {
      swapBanner.style.display = "none";
    }

    for (let i = 0; i < countToRender; i++) {
      const s = slotsState[i];
      const keyLbl = slotKeyLabel(i);
      const card = document.createElement("div");
      const isSwapSrc = swapSourceSlot === i;
      card.className = "slot-card" + (s.valid ? " populated" : "") + (isSwapSrc ? " swap-source" : "");
      card.dataset.slot = String(i);
      if (hasHid && supportsSwap && !slotsBusy && s.valid) {
        card.setAttribute("draggable", "true");
      }

      const metaText = s.valid
        ? `<strong>${(s.title || `slot_${i + 1}`).replace(/</g, "&lt;")}</strong> &bull; ${s.noteCount} notes @ ${s.bpm} BPM${s.loop ? " (Loop)" : ""}`
        : `<span class="muted">Empty slot</span>`;

      let actionsHtml = "";
      if (swapSourceSlot !== null) {
        if (isSwapSrc) {
          actionsHtml = `<button class="sm" data-action="cancel-swap" data-slot="${i}">Cancel</button>`;
        } else {
          actionsHtml = `<button class="sm amber" data-action="swap-target" data-slot="${i}">Swap Here</button>`;
        }
      } else {
        actionsHtml = `
          <button class="sm green" data-action="save" data-slot="${i}" ${!(hasHid && supportsSlots && hasSlotNotes && !slotsBusy) ? "disabled" : ""}>
            ${s.valid ? "Overwrite" : "Save"}
          </button>
          <button class="sm primary" data-action="play" data-slot="${i}" ${!(hasHid && supportsSlots && s.valid && !slotsBusy) ? "disabled" : ""}>Play</button>
          <button class="sm" data-action="swap-start" data-slot="${i}" ${!(hasHid && supportsSwap && !slotsBusy) ? "disabled" : ""} title="${supportsSwap ? "Swap this slot with another slot" : "Flash v4+ firmware to enable slot swapping"}">Swap</button>
          <button class="sm danger" data-action="clear" data-slot="${i}" ${!(hasHid && supportsSlots && s.valid && !slotsBusy) ? "disabled" : ""}>Clear</button>
        `;
      }

      card.innerHTML = `
        <div class="slot-head">
          <span>Slot ${i + 1}</span>
          <span class="keycap">MO(1)+${keyLbl}</span>
        </div>
        <div style="font-size:0.79rem; min-height:20px; word-break:break-word;">${metaText}</div>
        <div class="slot-actions">${actionsHtml}</div>
      `;
      slotsGrid.appendChild(card);
    }

    const used = slotsState.slice(0, activeSlotCount).filter((s) => s.valid).length;
    btnExportSlots.disabled = !(hasHid && supportsRead && used > 0 && !slotsBusy);
    btnExportSlots.title = (hasHid && !supportsRead)
      ? "Flash v5 firmware to export saved slots from your keyboard"
      : (used === 0 ? "Save at least one slot before exporting" : "Export all saved keyboard slots to a .json backup file");
    btnImportSlots.disabled = !(hasHid && supportsSlots && !slotsBusy);
    btnImportSlots.title = (hasHid && !supportsSlots)
      ? "Flash v2+ firmware to import saved slots"
      : "Restore saved slots from a .json backup file onto your keyboard";

    if (hasHid && firmwareProtocolVer === 1) {
      flashInfoBadge.textContent = "Firmware v1 â€” flash updated firmware for persistent MO(1) + 1..0 slots";
      flashInfoBadge.className = "badge warn";
    } else if (hasHid && firmwareProtocolVer >= 2) {
      const verHint = !supportsSwap
        ? " Â· flash v5 for swap & export"
        : (!supportsRead ? " Â· flash v5 for JSON export" : "");
      flashInfoBadge.textContent = `${used}/${activeSlotCount} saved (${slotMaxNotes} notes max${verHint})`;
      flashInfoBadge.className = "badge ok";
    } else {
      flashInfoBadge.textContent = "Hold MO(1) + press 1..9, 0 (Stop: top-right Bspc)";
      flashInfoBadge.className = "badge";
    }
  }

  btnCancelSwap.addEventListener("click", () => {
    swapSourceSlot = null;
    renderSlotsGrid();
  });

  slotsGrid.addEventListener("click", async (e: any) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const slotIdx = parseInt(btn.dataset.slot, 10);
    const action = btn.dataset.action;
    if (action === "save") await saveCurrentSongToSlot(slotIdx);
    else if (action === "play") await playSavedSlot(slotIdx);
    else if (action === "clear") await clearSavedSlot(slotIdx);
    else if (action === "swap-start") {
      swapSourceSlot = slotIdx;
      renderSlotsGrid();
    } else if (action === "cancel-swap") {
      swapSourceSlot = null;
      renderSlotsGrid();
    } else if (action === "swap-target") {
      const src = swapSourceSlot;
      swapSourceSlot = null;
      renderSlotsGrid();
      if (src !== null && src !== slotIdx) {
        await swapSlots(src, slotIdx);
      }
    }
  });

  slotsGrid.addEventListener("dragstart", (e: any) => {
    const card = e.target.closest(".slot-card[data-slot]");
    if (!card || firmwareProtocolVer < 4 || slotsBusy) return;
    dragSourceSlot = parseInt(card.dataset.slot, 10);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(dragSourceSlot));
  });

  slotsGrid.addEventListener("dragover", (e: any) => {
    if (dragSourceSlot === null) return;
    const card = e.target.closest(".slot-card[data-slot]");
    if (!card) return;
    const targetIdx = parseInt(card.dataset.slot, 10);
    if (targetIdx !== dragSourceSlot) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      card.classList.add("drag-target");
    }
  });

  slotsGrid.addEventListener("dragleave", (e: any) => {
    const card = e.target.closest(".slot-card[data-slot]");
    if (card) card.classList.remove("drag-target");
  });

  slotsGrid.addEventListener("drop", async (e: any) => {
    const card = e.target.closest(".slot-card[data-slot]");
    if (card) card.classList.remove("drag-target");
    if (dragSourceSlot === null || !card) return;
    e.preventDefault();
    const targetIdx = parseInt(card.dataset.slot, 10);
    const src = dragSourceSlot;
    dragSourceSlot = null;
    if (src !== targetIdx) {
      await swapSlots(src, targetIdx);
    }
  });

  slotsGrid.addEventListener("dragend", () => {
    dragSourceSlot = null;
    slotsGrid.querySelectorAll(".drag-target").forEach((c: Element) => c.classList.remove("drag-target"));
  });

  // --- WebHID Transport ---
  function makePacket(cmd: number, payload: number[] = []) {
    const pkt = new Uint8Array(RAW_EPSIZE);
    pkt[0] = MAGIC_0;
    pkt[1] = MAGIC_1;
    pkt[2] = cmd;
    for (let i = 0; i < payload.length && i + 3 < RAW_EPSIZE; i++) {
      pkt[i + 3] = payload[i] & 0xFF;
    }
    return pkt;
  }

  async function sendHidPacket(cmd: number, payload: number[] = []) {
    if (!hidDevice || !hidDevice.opened) return false;
    try {
      await hidDevice.sendReport(0, makePacket(cmd, payload));
      return true;
    } catch (err) {
      console.error("WebHID sendReport error:", err);
      setHidConnected(null);
      return false;
    }
  }

  async function querySlotInfo(slotIdx: number, timeoutMs = 600) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!hidDevice || !hidDevice.opened) return false;
      try {
        const replyPromise = new Promise<void>((resolve, reject) => {
          if (pendingSlotInfo) {
            const old = pendingSlotInfo;
            pendingSlotInfo = null;
            clearTimeout(old.timer);
            old.reject(new Error("Superseded slot info"));
          }
          const timer = setTimeout(() => {
            if (pendingSlotInfo && pendingSlotInfo.slotIdx === slotIdx) {
              pendingSlotInfo = null;
            }
            reject(new Error(`Timeout reading slot ${slotIdx + 1} info`));
          }, timeoutMs);
          pendingSlotInfo = { slotIdx, resolve, reject, timer };
        });
        replyPromise.catch(() => {});
        const sent = await sendHidPacket(CMD_SLOT_INFO, [slotIdx]);
        if (!sent) {
          if (pendingSlotInfo && pendingSlotInfo.slotIdx === slotIdx) {
            const old = pendingSlotInfo;
            pendingSlotInfo = null;
            clearTimeout(old.timer);
          }
          return false;
        }
        await replyPromise;
        return true;
      } catch (_) {
        if (attempt === 2 || !hidDevice || !hidDevice.opened) return false;
      }
    }
    return false;
  }

  async function refreshAllSlotsInfo() {
    if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 2) return;
    const gen = ++slotRefreshGen;
    for (let i = 0; i < activeSlotCount; i++) {
      if (gen !== slotRefreshGen || !hidDevice || !hidDevice.opened) return;
      await querySlotInfo(i).catch(() => {});
    }
  }

  function clearPingTimers() {
    if (pingRetryTimer) { clearTimeout(pingRetryTimer); pingRetryTimer = null; }
    if (pingTimeoutTimer) { clearTimeout(pingTimeoutTimer); pingTimeoutTimer = null; }
  }

  function clearPendingHidOps(reason = "Keyboard disconnected") {
    slotRefreshGen++;
    if (pendingSlotInfo) {
      const req = pendingSlotInfo;
      pendingSlotInfo = null;
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
    if (pendingSlotRead) {
      const req = pendingSlotRead;
      pendingSlotRead = null;
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
    if (pendingSlotSaveAck) {
      const req = pendingSlotSaveAck;
      pendingSlotSaveAck = null;
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
    if (pendingBootloaderAck) {
      const req = pendingBootloaderAck;
      pendingBootloaderAck = null;
      clearTimeout(req.timer);
      req.resolve();
    }
  }

  function startPingWatchdog(dev: HIDDevice) {
    clearPingTimers();
    pingRetryTimer = setTimeout(() => {
      if (hidDevice === dev && dev.opened && firmwareProtocolVer === 0) {
        sendHidPacket(CMD_PING);
      }
    }, 700);
    pingTimeoutTimer = setTimeout(() => {
      if (hidDevice === dev && dev.opened && firmwareProtocolVer === 0) {
        hidStatus.textContent = "No Jukebox reply (stock firmware or busy HID)";
        hidStatus.className = "badge warn";
        btnConnect.textContent = "Reconnect Moonlander";
        modeReadout.textContent = "USB HID opened, but firmware did not answer ping. Hold MO(1): if 1..0 aren't purple/green, stock Oryx firmware is flashed. Otherwise close Oryx Live Training / Keymapp and click Reconnect.";
      }
    }, 2600);
  }

  function setHidConnected(dev: HIDDevice | null, infoText = "", badgeClass = "ok") {
    hidDevice = dev;
    if (dev && dev.opened) {
      hidStatus.textContent = infoText || `Connected: ${dev.productName || "Moonlander"}`;
      hidStatus.className = `badge ${badgeClass}`;
      btnConnect.textContent = firmwareProtocolVer > 0 ? "Reconnect / Refresh" : "Reconnect Moonlander";
    } else {
      clearPingTimers();
      clearPendingHidOps("Keyboard disconnected");
      firmwareProtocolVer = 0;
      firmwareFlashKb = 0;
      activeSlotCount = MAX_SLOTS_UI;
      slotsBusy = false;
      hidStatus.textContent = "Keyboard: Disconnected";
      hidStatus.className = "badge warn";
      btnConnect.textContent = "Connect Moonlander (WebHID)";
    }
    updateButtons();
  }

  async function attachHidDevice(dev: HIDDevice) {
    if (!dev.opened) await dev.open();
    firmwareProtocolVer = 0;
    firmwareFlashKb = 0;
    dev.oninputreport = (ev: HIDInputReportEvent) => {
      const data = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
      if (data.length < 4 || data[0] !== MAGIC_0 || data[1] !== MAGIC_1) return;

      if (data[2] === 0x81 && data.length >= 9) {
        clearPingTimers();
        firmwareProtocolVer = data[3];
        const maxNotes = data[7] | (data[8] << 8);
        if (firmwareProtocolVer >= 3 && data.length >= 15) {
          activeSlotCount = Math.min(MAX_SLOTS_UI, data[9] || 10);
          const flashKb = data[10] | (data[11] << 8);
          firmwareFlashKb = flashKb;
          slotMaxNotes = data[12] || SLOT_MAX_NOTES_DEFAULT;
          setHidConnected(dev, `Moonlander Ready (v${firmwareProtocolVer}, ${flashKb}KB Flash, ${activeSlotCount} Slots)`, "ok");
          refreshAllSlotsInfo();
        } else if (firmwareProtocolVer === 2 && data.length >= 13) {
          activeSlotCount = 4;
          const flashKb = data[10] | (data[11] << 8);
          firmwareFlashKb = flashKb;
          slotMaxNotes = data[12] || SLOT_MAX_NOTES_DEFAULT;
          setHidConnected(dev, `Moonlander Ready (v2, ${flashKb}KB Flash, 4 Slots)`, "ok");
          refreshAllSlotsInfo();
        } else {
          activeSlotCount = 0;
          firmwareFlashKb = 0;
          setHidConnected(dev, `Moonlander Ready (v${firmwareProtocolVer}, ${maxNotes}-note RAM)`, "ok");
        }
      } else if (data[2] === 0x8A && data.length >= 17) {
        const sIdx = data[3];
        if (sIdx < MAX_SLOTS_UI) {
          const valid = data[4] === 1;
          const noteCount = data[5] | (data[6] << 8);
          const bpm = data[7] || 120;
          const loop = data[8] !== 0;
          let title = "";
          for (let k = 9; k < 17 && data[k] !== 0; k++) {
            if (data[k] >= 32 && data[k] < 127) title += String.fromCharCode(data[k]);
          }
          slotsState[sIdx] = { index: sIdx, valid, noteCount, bpm, loop, title };
          renderSlotsGrid();
          if (pendingSlotInfo && pendingSlotInfo.slotIdx === sIdx) {
            const req = pendingSlotInfo;
            pendingSlotInfo = null;
            clearTimeout(req.timer);
            req.resolve();
          }
        }
      } else if (data[2] === 0x87 && data.length >= 8) {
        const ok = data[3] === 0;
        const sIdx = data[4];
        const savedNotes = data[5] | (data[6] << 8);
        if (pendingSlotSaveAck && pendingSlotSaveAck.slotIdx === sIdx) {
          const req = pendingSlotSaveAck;
          pendingSlotSaveAck = null;
          clearTimeout(req.timer);
          req.resolve({ ok, slotIdx: sIdx, savedNotes });
          return;
        }
        const keyLbl = slotKeyLabel(sIdx);
        if (ok) {
          modeReadout.textContent = savedNotes > 0
            ? `Saved ${savedNotes} notes to Slot ${sIdx + 1} â€” press MO(1) + ${keyLbl} anytime on your keyboard!`
            : `Cleared Slot ${sIdx + 1}.`;
        } else {
          modeReadout.textContent = `Flash write failed for Slot ${sIdx + 1}.`;
        }
        refreshAllSlotsInfo();
      } else if (data[2] === 0x8B && data.length >= 8) {
        const ok = data[3] === 0;
        const slotA = data[4];
        const slotB = data[5];
        modeReadout.textContent = ok
          ? `Swapped Slot ${slotA + 1} (MO(1)+${slotKeyLabel(slotA)}) \u2194 Slot ${slotB + 1} (MO(1)+${slotKeyLabel(slotB)}).`
          : `Failed to swap Slot ${slotA + 1} and Slot ${slotB + 1}.`;
        refreshAllSlotsInfo();
      } else if (data[2] === 0x8C && data.length >= 8) {
        const sIdx = data[3];
        const startIdx = data[4] | (data[5] << 8);
        const count = Math.min(6, data[6]);
        const valid = data[7] === 1;
        const notes = [];
        for (let k = 0; k < count; k++) {
          const off = 8 + k * 4;
          if (off + 3 >= data.length) break;
          const freqX10 = data[off] | (data[off + 1] << 8);
          const units = data[off + 2] | (data[off + 3] << 8);
          notes.push([freqX10, units]);
        }
        if (pendingSlotRead && pendingSlotRead.slotIdx === sIdx && pendingSlotRead.startIdx === startIdx) {
          const req = pendingSlotRead;
          pendingSlotRead = null;
          clearTimeout(req.timer);
          req.resolve({ valid, notes });
        }
      } else if (data[2] === 0x8D) {
        if (pendingBootloaderAck) {
          const req = pendingBootloaderAck;
          pendingBootloaderAck = null;
          clearTimeout(req.timer);
          req.resolve();
        }
      }
    };
    setHidConnected(dev, `Connected: ${dev.productName || "ZSA Keyboard"} (pinging...)`, "warn");
    const sent = await sendHidPacket(CMD_PING);
    if (sent) startPingWatchdog(dev);
  }

  btnConnect.addEventListener("click", async () => {
    if (!navigator.hid) return;
    try {
      if (hidDevice && hidDevice.opened && firmwareProtocolVer > 0) {
        await sendHidPacket(CMD_PING);
        return;
      }
      if (hidDevice && hidDevice.opened) {
        try { await hidDevice.close(); } catch (_) {}
        setHidConnected(null);
      }
      const devices = await navigator.hid.requestDevice({
        filters: [
          { vendorId: ZSA_VID, usagePage: RAW_USAGE_PAGE, usage: RAW_USAGE_ID },
          { usagePage: RAW_USAGE_PAGE, usage: RAW_USAGE_ID }
        ]
      });
      if (devices && devices.length > 0) await attachHidDevice(devices[0]);
    } catch (err: any) {
      modeReadout.textContent = `WebHID error: ${err?.message || err}`;
    }
  });

  if (navigator.hid) {
    navigator.hid.getDevices().then((devs) => {
      const match = devs.find((d) => d.collections?.some((c) => c.usagePage === RAW_USAGE_PAGE && c.usage === RAW_USAGE_ID));
      if (match) attachHidDevice(match).catch((err) => console.warn("WebHID auto-connect failed:", err));
    });
    navigator.hid.addEventListener("disconnect", (e) => {
      if (e.device === hidDevice) setHidConnected(null);
    });
  }

  // --- WebAudio ---
  function ensureAudioCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || (window as any).webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx!.state === "suspended") void audioCtx!.resume();
  }

  function stopAuditionClip() {
    if (auditionSource) {
      try { auditionSource.stop(); auditionSource.disconnect(); } catch (_) {}
      auditionSource = null;
      btnAuditionAudio.textContent = "Play Audio Clip";
    }
  }

  function stopPcTone() {
    if (activeOsc) {
      try { activeOsc.stop(); activeOsc.disconnect(); } catch (_) {}
      activeOsc = null;
    }
    if (activeGain) {
      try { activeGain.disconnect(); } catch (_) {}
      activeGain = null;
    }
  }

  function playPcTone(freqHz: number, durationMs: number) {
    stopPcTone();
    if (!freqHz || freqHz <= 0) return;
    ensureAudioCtx();
    const vol = parseFloat(rngVolume.value) || 0.12;
    if (vol <= 0 || !audioCtx) return;

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "square";
    osc.frequency.setValueAtTime(freqHz, audioCtx.currentTime);
    gain.gain.setValueAtTime(vol, audioCtx.currentTime);
    gain.gain.setValueAtTime(vol, audioCtx.currentTime + Math.max(0.005, durationMs / 1000 - 0.008));
    gain.gain.linearRampToValueAtTime(0.0001, audioCtx.currentTime + durationMs / 1000);

    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + durationMs / 1000 + 0.01);
    activeOsc = osc;
    activeGain = gain;
  }

  // --- Playback & Persistent Slot Upload Actions ---
  async function stopPlayback(sendUsbStop = true) {
    stopAuditionClip();
    if (playbackState.timerId) clearTimeout(playbackState.timerId);
    if (playbackState.rafId) cancelAnimationFrame(playbackState.rafId);
    playbackState.active = false;
    playbackState.mode = "idle";
    playbackState.timerId = null;
    playbackState.rafId = null;
    stopPcTone();
    if (sendUsbStop && hidDevice && hidDevice.opened) {
      await sendHidPacket(CMD_STOP);
    }
    nowPlayingNote.textContent = "Idle";
    nowPlayingNote.className = "badge";
    modeReadout.textContent = "Stopped";
    updateButtons();
    drawPianoRoll(0);
  }

  function startRealtimePlayback(mode: string, startOffsetInCropMs = 0) {
    stopPlayback(mode === "usbStream");
    const evs = croppedTimeline.events;
    if (!evs.length) return;
    if (mode === "pc" || chkAlsoPcAudio.checked) ensureAudioCtx();

    let idx = evs.findIndex((e) => e.startMs + e.durationMs > startOffsetInCropMs);
    if (idx < 0) idx = 0;

    playbackState.active = true;
    playbackState.mode = mode;
    playbackState.offsetMs = startOffsetInCropMs;
    playbackState.startTimePerf = performance.now();
    playbackState.eventIdx = idx;
    modeReadout.textContent = mode === "usbStream" ? "Live Streaming cropped section over USB..." : "Previewing cropped section on PC...";
    updateButtons();

    function scheduleNext() {
      if (!playbackState.active) return;
      const nowElapsed = (performance.now() - playbackState.startTimePerf) + playbackState.offsetMs;
      while (playbackState.eventIdx < evs.length && evs[playbackState.eventIdx].startMs + evs[playbackState.eventIdx].durationMs <= nowElapsed) {
        playbackState.eventIdx++;
      }
      if (playbackState.eventIdx >= evs.length) {
        stopPlayback(mode === "usbStream");
        modeReadout.textContent = "Finished cropped section";
        return;
      }

      const ev = evs[playbackState.eventIdx];
      const waitMs = ev.startMs - nowElapsed;
      if (waitMs > 4) {
        playbackState.timerId = setTimeout(scheduleNext, waitMs);
        return;
      }

      const remainingDur = Math.max(12, Math.round((ev.startMs + ev.durationMs) - nowElapsed));
      if (ev.isRest) {
        stopPcTone();
        if (mode === "usbStream") sendHidPacket(CMD_TONE, [0, 0, 0, 0]);
        nowPlayingNote.textContent = "REST";
        nowPlayingNote.className = "badge";
      } else {
        const freqX10 = Math.min(65535, Math.round(ev.freq * 10));
        const watchdogMs = Math.min(60000, remainingDur + 35);
        if (mode === "pc" || (mode === "usbStream" && chkAlsoPcAudio.checked)) {
          playPcTone(ev.freq, remainingDur);
        }
        if (mode === "usbStream") {
          sendHidPacket(CMD_TONE, [freqX10 & 0xFF, (freqX10 >> 8) & 0xFF, watchdogMs & 0xFF, (watchdogMs >> 8) & 0xFF]);
        }
        nowPlayingNote.textContent = `${midiToDisplayName(ev.midi)} (${ev.freq.toFixed(1)} Hz)`;
        nowPlayingNote.className = "badge ok";
      }

      playbackState.eventIdx++;
      playbackState.timerId = setTimeout(scheduleNext, remainingDur);
    }

    function renderTick() {
      if (!playbackState.active) return;
      const elapsedInCrop = (performance.now() - playbackState.startTimePerf) + playbackState.offsetMs;
      const firstOrig = evs[0]?.origStartMs ?? cropStartMs;
      const absMs = Math.min(cropEndMs, firstOrig + elapsedInCrop);
      lastPlayheadFullMs = absMs;
      drawPianoRoll(absMs);
      playbackState.rafId = requestAnimationFrame(renderTick);
    }

    scheduleNext();
    renderTick();
  }

  async function uploadNotesToRamBuffer(notes: any[]) {
    await sendHidPacket(CMD_BUF_CLEAR);
    await new Promise((r) => setTimeout(r, 15));
    for (let i = 0; i < notes.length; i += 7) {
      const slice = notes.slice(i, i + 7);
      const payload = [slice.length];
      for (const n of slice) {
        payload.push(n.freqX10 & 0xFF, (n.freqX10 >> 8) & 0xFF);
        payload.push(n.units & 0xFF, (n.units >> 8) & 0xFF);
      }
      const ok = await sendHidPacket(CMD_BUF_APPEND, payload);
      if (!ok) return false;
      await new Promise((r) => setTimeout(r, 8));
    }
    return true;
  }

  async function uploadAndPlayBuffer() {
    if (!hidDevice || !hidDevice.opened || !currentQmk.notes.length) return;
    await stopPlayback(true);
    const notes = currentQmk.notes.slice(0, 512);
    modeReadout.textContent = `Uploading ${notes.length} cropped notes to Moonlander SRAM...`;
    const ok = await uploadNotesToRamBuffer(notes);
    if (!ok) { modeReadout.textContent = "USB upload interrupted."; return; }

    await sendHidPacket(CMD_BUF_PLAY, [currentQmk.bpm & 0xFF, chkLoop.checked ? 1 : 0]);
    playbackState.active = true;
    playbackState.mode = "usbBuffer";
    btnStop.disabled = false;
    nowPlayingNote.textContent = `RAM Buffer (${notes.length} notes @ ${currentQmk.bpm} BPM)`;
    nowPlayingNote.className = "badge ok";
    modeReadout.textContent = "Playing cropped melody from Moonlander RAM.";
  }

  async function saveCurrentSongToSlot(slotIdx: number) {
    if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 2 || slotsBusy || !slotQmk.notes.length) return;
    await stopPlayback(true);
    const notes = slotQmk.notes.slice(0, slotMaxNotes);
    while (notes.length > 0 && notes[notes.length - 1].isRest) notes.pop();
    if (!notes.length) return;

    const keyLbl = slotKeyLabel(slotIdx);
    modeReadout.textContent = `Uploading ${notes.length} notes & flashing to Slot ${slotIdx + 1} (MO(1) + ${keyLbl})...`;
    const ok = await uploadNotesToRamBuffer(notes);
    if (!ok) { modeReadout.textContent = "USB upload interrupted before Flash save."; return; }

    await new Promise((r) => setTimeout(r, 15));
    const rawTag = (txtSlotTag.value || txtSongName.value || `slot_${slotIdx + 1}`).trim();
    const cleanTag = rawTag.replace(/[^\x20-\x7E]/g, "").slice(0, 7) || `slot_${slotIdx + 1}`;
    const titleBytes = Array.from({ length: 8 }, (_, k) => (k < cleanTag.length ? cleanTag.charCodeAt(k) : 0));
    await sendHidPacket(CMD_SLOT_SAVE, [
      slotIdx & 0xFF,
      slotQmk.bpm & 0xFF,
      chkLoop.checked ? 1 : 0,
      ...titleBytes
    ]);
  }

  async function swapSlots(slotA: number, slotB: number) {
    if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 4 || slotsBusy) return;
    if (slotA === slotB || slotA < 0 || slotB < 0 || slotA >= activeSlotCount || slotB >= activeSlotCount) return;
    await stopPlayback(false);
    modeReadout.textContent = `Swapping Slot ${slotA + 1} \u2194 Slot ${slotB + 1} in Flash...`;
    await sendHidPacket(CMD_SLOT_SWAP, [slotA & 0xFF, slotB & 0xFF]);
  }

  async function playSavedSlot(slotIdx: number) {
    if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 2 || slotsBusy) return;
    await stopPlayback(false);
    await sendHidPacket(CMD_SLOT_PLAY, [slotIdx & 0xFF]);
    playbackState.active = true;
    playbackState.mode = "usbBuffer";
    btnStop.disabled = false;
    const s = slotsState[slotIdx];
    const keyLbl = slotKeyLabel(slotIdx);
    nowPlayingNote.textContent = `Slot ${slotIdx + 1}: ${s?.title || ""}`;
    nowPlayingNote.className = "badge ok";
    modeReadout.textContent = `Playing saved Slot ${slotIdx + 1} (same as pressing MO(1) + ${keyLbl} on keyboard).`;
  }

  async function clearSavedSlot(slotIdx: number) {
    if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 2 || slotsBusy) return;
    await stopPlayback(false);
    modeReadout.textContent = `Clearing Slot ${slotIdx + 1}...`;
    await sendHidPacket(CMD_SLOT_CLEAR, [slotIdx & 0xFF]);
  }

  async function readSlotChunk(slotIdx: number, startIdx: number, timeoutMs = 1500): Promise<any> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const replyPromise = new Promise((resolve, reject) => {
          clearPendingHidOps("Superseded HID read");
          const timer = setTimeout(() => {
            if (pendingSlotRead && pendingSlotRead.slotIdx === slotIdx && pendingSlotRead.startIdx === startIdx) {
              pendingSlotRead = null;
            }
            reject(new Error(`Timed out reading Slot ${slotIdx + 1} @ note ${startIdx}`));
          }, timeoutMs);
          pendingSlotRead = { slotIdx, startIdx, resolve, reject, timer };
        });
        replyPromise.catch(() => {});
        const sent = await sendHidPacket(CMD_SLOT_READ, [
          slotIdx & 0xFF,
          startIdx & 0xFF,
          (startIdx >> 8) & 0xFF
        ]);
        if (!sent) {
          clearPendingHidOps("Failed to send slot read request");
          throw new Error("Failed to send slot read request");
        }
        return await replyPromise;
      } catch (err) {
        if (attempt === 2 || !hidDevice || !hidDevice.opened) throw err;
      }
    }
    throw new Error(`Failed reading Slot ${slotIdx + 1}`);
  }

  function waitForSlotSaveAck(slotIdx: number, timeoutMs = 4000): Promise<any> {
    return new Promise((resolve, reject) => {
      clearPendingHidOps("Superseded HID save");
      const timer = setTimeout(() => {
        if (pendingSlotSaveAck && pendingSlotSaveAck.slotIdx === slotIdx) {
          pendingSlotSaveAck = null;
        }
        reject(new Error(`Timed out waiting for Flash save on Slot ${slotIdx + 1}`));
      }, timeoutMs);
      pendingSlotSaveAck = { slotIdx, resolve, reject, timer };
    });
  }

  async function exportAllSlotsJson() {
    if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 5 || slotsBusy) return;
    const saved = slotsState.slice(0, activeSlotCount).filter((s) => s.valid);
    if (!saved.length) {
      modeReadout.textContent = "No saved slots to export.";
      return;
    }

    slotsBusy = true;
    updateButtons();
    try {
      const exported = [];
      let totalNotes = 0;
      for (let idx = 0; idx < saved.length; idx++) {
        const s = saved[idx];
        modeReadout.textContent = `Exporting Slot ${s.index + 1} (${idx + 1}/${saved.length}): "${s.title || `slot_${s.index + 1}`}"...`;
        const notes = [];
        let cursor = 0;
        while (cursor < s.noteCount) {
          const chunk = await readSlotChunk(s.index, cursor);
          if (!chunk.valid || !chunk.notes.length) break;
          for (const pair of chunk.notes) {
            if (notes.length < s.noteCount) notes.push(pair);
          }
          cursor += chunk.notes.length;
        }
        if (notes.length !== s.noteCount) {
          throw new Error(`Incomplete read on Slot ${s.index + 1} (got ${notes.length}/${s.noteCount} notes).`);
        }
        totalNotes += notes.length;
        exported.push({
          slot: s.index,
          title: s.title || `slot_${s.index + 1}`,
          bpm: s.bpm,
          loop: Boolean(s.loop),
          notes
        });
      }

      const payload = {
        format: "moonlander-jukebox-slots",
        version: 1,
        exportedAt: new Date().toISOString(),
        slotCount: activeSlotCount,
        slots: exported
      };
      const stamp = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(payload, null, 2) + "\n"], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `moonlander-jukebox-slots-${stamp}.json`;
      a.click();
      URL.revokeObjectURL(url);
      modeReadout.textContent = `Exported ${exported.length} slot(s) (${totalNotes} notes total) to moonlander-jukebox-slots-${stamp}.json.`;
    } catch (err: any) {
      modeReadout.textContent = `Export failed: ${err?.message || err}`;
    } finally {
      slotsBusy = false;
      updateButtons();
    }
  }

  async function importSlotsFromJson(file: File) {
    if (!file || !hidDevice || !hidDevice.opened || firmwareProtocolVer < 2 || slotsBusy) return;
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (_) {
      modeReadout.textContent = "Import failed: invalid JSON file.";
      return;
    }

    const rawSlots = Array.isArray(parsed?.slots) ? parsed.slots : null;
    if (!rawSlots) {
      modeReadout.textContent = "Import failed: missing 'slots' array in backup JSON.";
      return;
    }

    const bySlot = new Map();
    let truncatedCount = 0;
    for (const entry of rawSlots) {
      const slotIdx = Number(entry?.slot);
      if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= activeSlotCount) continue;
      if (!Array.isArray(entry?.notes) || entry.notes.length === 0) continue;
      const notes = [];
      for (const item of entry.notes) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const fx = Math.max(0, Math.min(65535, Math.round(Number(item[0]) || 0)));
        const units = Math.max(1, Math.min(65535, Math.round(Number(item[1]) || 1)));
        notes.push({ freqX10: fx, units });
      }
      if (!notes.length) continue;
      if (notes.length > slotMaxNotes) {
        notes.length = slotMaxNotes;
        truncatedCount++;
      }
      const bpm = Math.max(20, Math.min(255, Math.round(Number(entry.bpm) || 120)));
      const loop = Boolean(entry.loop);
      const rawTitle = typeof entry.title === "string" ? entry.title.trim() : "";
      const title = rawTitle.replace(/[^\x20-\x7E]/g, "").slice(0, 7) || `slot_${slotIdx + 1}`;
      bySlot.set(slotIdx, { slotIdx, title, bpm, loop, notes });
    }

    const toWrite = Array.from(bySlot.values()).sort((a, b) => a.slotIdx - b.slotIdx);
    if (!toWrite.length) {
      modeReadout.textContent = `Import failed: no valid slots (0â€“${activeSlotCount - 1}) found in backup.`;
      return;
    }

    const overwriting = toWrite.filter((w) => slotsState[w.slotIdx]?.valid).map((w) => w.slotIdx + 1);
    const slotList = toWrite.map((w) => `Slot ${w.slotIdx + 1} ("${w.title}", ${w.notes.length} notes)`).join("\n  ");
    const warnLine = overwriting.length ? `\n\nWill overwrite currently saved slot(s): ${overwriting.join(", ")}.` : "";
    const truncLine = truncatedCount ? `\n(${truncatedCount} slot(s) trimmed to ${slotMaxNotes} notes.)` : "";
    if (!window.confirm(`Restore ${toWrite.length} slot(s) to Moonlander Flash?\n  ${slotList}${warnLine}${truncLine}\n\nUnlisted slots will stay untouched.`)) {
      return;
    }

    slotsBusy = true;
    updateButtons();
    try {
      await stopPlayback(true);
      let okCount = 0;
      const failed = [];
      for (let i = 0; i < toWrite.length; i++) {
        const w = toWrite[i];
        modeReadout.textContent = `Restoring Slot ${w.slotIdx + 1} (${i + 1}/${toWrite.length}): "${w.title}" (${w.notes.length} notes)...`;
        const uploaded = await uploadNotesToRamBuffer(w.notes);
        if (!uploaded) throw new Error(`USB upload interrupted on Slot ${w.slotIdx + 1}.`);
        await new Promise((r) => setTimeout(r, 15));
        const titleBytes = Array.from({ length: 8 }, (_, k) => (k < w.title.length ? w.title.charCodeAt(k) : 0));
        const ackPromise = waitForSlotSaveAck(w.slotIdx);
        ackPromise.catch(() => {});
        const sent = await sendHidPacket(CMD_SLOT_SAVE, [
          w.slotIdx & 0xFF,
          w.bpm & 0xFF,
          w.loop ? 1 : 0,
          ...titleBytes
        ]);
        if (!sent) {
          clearPendingHidOps(`Failed sending Flash save for Slot ${w.slotIdx + 1}.`);
          throw new Error(`Failed sending Flash save for Slot ${w.slotIdx + 1}.`);
        }
        const ack = await ackPromise;
        if (ack.ok) okCount++;
        else failed.push(w.slotIdx + 1);
      }
      await refreshAllSlotsInfo();
      modeReadout.textContent = failed.length
        ? `Restored ${okCount}/${toWrite.length} slot(s); Flash write failed on slot(s): ${failed.join(", ")}.`
        : `Restored ${okCount} slot(s) to Moonlander Flash!${truncatedCount ? ` (${truncatedCount} trimmed to ${slotMaxNotes} notes)` : ""}`;
    } catch (err: any) {
      modeReadout.textContent = `Import failed: ${err?.message || err}`;
      await refreshAllSlotsInfo();
    } finally {
      slotsBusy = false;
      updateButtons();
    }
  }

  // --- Visual Piano Roll + Interactive Crop Handles ---
  function drawPianoRoll(playheadFullMs = 0) {
    const w = canvas.width, h = canvas.height;
    ctx2d.clearRect(0, 0, w, h);

    const cs = getComputedStyle(document.body);
    const colAccent = cs.getPropertyValue("--accent").trim() || "#d91e2a";
    const colAccent2 = cs.getPropertyValue("--accent-2").trim() || "#ff8c00";
    const colOk = cs.getPropertyValue("--ok").trim() || "#39ff14";
    const colMuted = cs.getPropertyValue("--muted").trim() || "#8a8580";

    const evs = fullTimeline.events;
    const pitched = evs.filter((e) => !e.isRest);
    if (!pitched.length) {
      ctx2d.fillStyle = colMuted;
      ctx2d.font = "13px Consolas, monospace";
      ctx2d.fillText("NO MELODY DATA // LOAD .MID OR AUDIO FILE", 20, h / 2 + 5);
      return;
    }

    const totalMs = Math.max(1, fullTimeline.totalMs);
    let minM = 127, maxM = 0;
    for (const e of pitched) {
      if (e.midi < minM) minM = e.midi;
      if (e.midi > maxM) maxM = e.midi;
    }
    const span = Math.max(12, maxM - minM + 4);
    const baseM = Math.max(0, minM - 2);

    ctx2d.strokeStyle = "rgba(255, 140, 0, 0.14)";
    ctx2d.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (h * i) / 4;
      ctx2d.beginPath(); ctx2d.moveTo(0, y); ctx2d.lineTo(w, y); ctx2d.stroke();
    }

    const xStart = (cropStartMs / totalMs) * w;
    const xEnd = (cropEndMs / totalMs) * w;

    // Highlight active cropped region
    ctx2d.fillStyle = "rgba(255, 140, 0, 0.06)";
    ctx2d.fillRect(xStart, 0, Math.max(0, xEnd - xStart), h);

    for (const e of pitched) {
      const x = (e.startMs / totalMs) * w;
      const bw = Math.max(2, (e.durationMs / totalMs) * w - 0.5);
      const normY = 1 - (e.midi - baseM) / span;
      const bh = Math.max(5, Math.min(14, (h / span) * 0.9));
      const y = Math.max(2, Math.min(h - bh - 2, normY * (h - 10) + 5 - bh / 2));

      const inCrop = (e.startMs + e.durationMs) > cropStartMs && e.startMs < cropEndMs;
      const active = playheadFullMs > 0 && playheadFullMs >= e.startMs && playheadFullMs < e.startMs + e.durationMs;
      ctx2d.fillStyle = active ? colOk : (inCrop ? colAccent : "rgba(138, 133, 128, 0.28)");
      ctx2d.fillRect(x, y, bw, bh);
    }

    // Dim cropped-out edges
    ctx2d.fillStyle = "rgba(8, 8, 10, 0.68)";
    if (xStart > 0) ctx2d.fillRect(0, 0, xStart, h);
    if (xEnd < w) ctx2d.fillRect(xEnd, 0, w - xEnd, h);

    // Draw Crop Start Handle & Crop End Handle
    ctx2d.fillStyle = colOk;
    ctx2d.fillRect(xStart - 1.5, 0, 3, h);
    ctx2d.fillRect(xStart - 1.5, 0, 11, 16);
    ctx2d.fillStyle = "#08080a";
    ctx2d.font = "bold 10px monospace";
    ctx2d.fillText("S", xStart + 1.5, 11.5);

    ctx2d.fillStyle = colAccent2;
    ctx2d.fillRect(xEnd - 1.5, 0, 3, h);
    ctx2d.fillRect(xEnd - 9.5, 0, 11, 16);
    ctx2d.fillStyle = "#08080a";
    ctx2d.fillText("E", xEnd - 7, 11.5);

    if (playheadFullMs > 0 && playheadFullMs <= totalMs) {
      const px = (playheadFullMs / totalMs) * w;
      ctx2d.strokeStyle = "#ffffff";
      ctx2d.lineWidth = 1.5;
      ctx2d.beginPath(); ctx2d.moveTo(px, 0); ctx2d.lineTo(px, h); ctx2d.stroke();
    }
  }

  function pointerToFullMs(clientX: number) {
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * fullTimeline.totalMs;
  }

  canvas.addEventListener("pointerdown", (ev: PointerEvent) => {
    if (!fullTimeline.events.length) return;
    const rect = canvas.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * canvas.width;
    const totalMs = Math.max(1, fullTimeline.totalMs);
    const xStart = (cropStartMs / totalMs) * canvas.width;
    const xEnd = (cropEndMs / totalMs) * canvas.width;

    if (Math.abs(px - xStart) <= 14) {
      dragMode = "start";
      canvas.setPointerCapture(ev.pointerId);
    } else if (Math.abs(px - xEnd) <= 14) {
      dragMode = "end";
      canvas.setPointerCapture(ev.pointerId);
    } else {
      const fullMs = pointerToFullMs(ev.clientX);
      if (fullMs >= cropStartMs && fullMs <= cropEndMs) {
        const offsetInCrop = Math.max(0, fullMs - (croppedTimeline.events[0]?.origStartMs ?? cropStartMs));
        if (playbackState.active && (playbackState.mode === "pc" || playbackState.mode === "usbStream")) {
          startRealtimePlayback(playbackState.mode, offsetInCrop);
        } else {
          startRealtimePlayback(hidDevice && hidDevice.opened ? "usbStream" : "pc", offsetInCrop);
        }
      } else {
        // Clicking outside moves the nearest crop boundary
        if (fullMs < cropStartMs) setCropBoundsMs(fullMs, cropEndMs);
        else setCropBoundsMs(cropStartMs, fullMs);
      }
    }
  });

  canvas.addEventListener("pointermove", (ev: PointerEvent) => {
    if (!fullTimeline.events.length) return;
    if (dragMode) {
      const ms = pointerToFullMs(ev.clientX);
      if (dragMode === "start") setCropBoundsMs(Math.min(ms, cropEndMs - 100), cropEndMs);
      else if (dragMode === "end") setCropBoundsMs(cropStartMs, Math.max(ms, cropStartMs + 100));
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * canvas.width;
    const totalMs = Math.max(1, fullTimeline.totalMs);
    const xStart = (cropStartMs / totalMs) * canvas.width;
    const xEnd = (cropEndMs / totalMs) * canvas.width;
    canvas.style.cursor = (Math.abs(px - xStart) <= 14 || Math.abs(px - xEnd) <= 14) ? "ew-resize" : "crosshair";
  });

  canvas.addEventListener("pointerup", (ev: PointerEvent) => {
    if (dragMode) {
      dragMode = null;
      try { canvas.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
  });

  // --- Crop State Synchronization ---
  function setCropBoundsMs(startMs: number, endMs: number) {
    const totalMs = Math.max(100, fullTimeline.totalMs);
    cropStartMs = Math.max(0, Math.min(totalMs - 100, startMs));
    cropEndMs = Math.max(cropStartMs + 100, Math.min(totalMs, endMs));
    const sSec = (cropStartMs / 1000).toFixed(1);
    const eSec = (cropEndMs / 1000).toFixed(1);
    rngCropStart.value = sSec;
    numCropStart.value = sSec;
    rngCropEnd.value = eSec;
    numCropEnd.value = eSec;
    applyCropToOutputs();
  }

  function applyCropToOutputs() {
    const maxNotes = Math.max(16, Math.min(512, parseInt(numMaxNotes.value, 10) || 512));
    croppedTimeline = cropTimelineEvents(fullTimeline.events, cropStartMs, cropEndMs);
    totalCroppedQmkEntries = countQmkEntries(croppedTimeline.events, fullTimeline.baseBpm);
    currentQmk = timelineToQmkNotes(croppedTimeline.events, fullTimeline.baseBpm, maxNotes);
    slotQmk = timelineToQmkNotes(croppedTimeline.events, fullTimeline.baseBpm, slotMaxNotes);

    const pitchedCount = croppedTimeline.events.filter((e) => !e.isRest).length;
    const fullPitched = fullTimeline.events.filter((e) => !e.isRest).length;
    const octVal = parseInt(rngOctave.value, 10) || 0;
    const octNote = fullTimeline.effectiveOctaveShift !== octVal
      ? ` (effective oct ${fullTimeline.effectiveOctaveShift >= 0 ? "+" : ""}${fullTimeline.effectiveOctaveShift})`
      : "";

    convStats.textContent =
      `Full: ${fullPitched} notes (${formatTime(fullTimeline.totalMs)}) | ` +
      `Cropped: ${pitchedCount} notes (${formatTime(croppedTimeline.durationMs)}) @ ${fullTimeline.baseBpm} BPM${octNote}.`;

    if (totalCroppedQmkEntries === 0) {
      cropFitBadge.textContent = "No notes in crop";
      cropFitBadge.className = "badge warn";
    } else if (totalCroppedQmkEntries <= slotMaxNotes) {
      cropFitBadge.textContent = `${totalCroppedQmkEntries}/${slotMaxNotes} Flash slot entries (Fits!)`;
      cropFitBadge.className = "badge ok";
    } else {
      cropFitBadge.textContent = `${totalCroppedQmkEntries}/${slotMaxNotes} entries (Slot trims to ${slotMaxNotes}; RAM/Stream plays more)`;
      cropFitBadge.className = "badge warn";
    }

    timeReadout.textContent = `Crop: ${formatTime(cropStartMs)} \u2192 ${formatTime(cropEndMs)} (${((cropEndMs - cropStartMs) / 1000).toFixed(1)}s)`;
    cOutput.value = generateQmkCCode(currentQmk, txtSongName.value);
    drawPianoRoll(lastPlayheadFullMs);
    updateButtons();
  }

  function updateButtons() {
    const hasFull = fullTimeline.events.some((e) => !e.isRest);
    const hasNotes = currentQmk.notes.length > 0;
    const hasHid = Boolean(hidDevice && hidDevice.opened);
    btnPcPlay.disabled = !hasNotes;
    btnUsbUpload.disabled = !(hasNotes && hasHid && !slotsBusy);
    btnUsbStream.disabled = !(hasNotes && hasHid && !slotsBusy);
    btnStop.disabled = !(playbackState.active || hasHid);
    btnDownloadCroppedMid.disabled = !hasNotes;
    btnCopyC.disabled = !hasNotes;
    btnDownloadH.disabled = !hasNotes;
    btnCropSetStart.disabled = !hasFull;
    btnCropSetEnd.disabled = !hasFull;
    btnCropFitSlot.disabled = !hasFull;
    btnCropReset.disabled = !hasFull;
    renderSlotsGrid();
  }

  function recomputeMelody(resetCropToFull = false) {
    if (!currentMidi) return;

    const manualOctave = parseInt(rngOctave.value, 10) || 0;
    const speedMult = parseFloat(rngSpeed.value) || 1.0;
    const repeatGapMs = parseInt(rngGap.value, 10) || 0;

    lblOctave.textContent = (manualOctave >= 0 ? "+" : "") + manualOctave;
    lblSpeed.textContent = speedMult.toFixed(2) + "x";
    lblGap.textContent = repeatGapMs + " ms";

    fullTimeline = buildFullMonophonicTimeline(currentMidi, selectedTracks, {
      includeDrums: chkIncludeDrums.checked,
      polyMode: selPolyMode.value,
      manualOctave,
      autoOctave: chkAutoOctave.checked,
      speedMult,
      repeatGapMs
    });

    const maxSec = Math.max(0.5, Math.ceil((fullTimeline.totalMs / 1000) * 10) / 10);
    rngCropStart.max = String(maxSec);
    numCropStart.max = String(maxSec);
    rngCropEnd.max = String(maxSec);
    numCropEnd.max = String(maxSec);

    if (resetCropToFull || cropEndMs <= cropStartMs || cropEndMs > fullTimeline.totalMs) {
      setCropBoundsMs(0, fullTimeline.totalMs);
    } else {
      setCropBoundsMs(cropStartMs, cropEndMs);
    }
  }

  function renderTrackList() {
    trackList.innerHTML = "";
    if (!currentMidi || !currentMidi.tracks.length) {
      trackList.innerHTML = `<div class="muted">No playable note tracks found.</div>`;
      return;
    }

    currentMidi.tracks.forEach((tr: any, idx: number) => {
      const div = document.createElement("div");
      div.className = "track-item" + (selectedTracks.has(idx) ? " selected" : "");
      const rangeStr = `${midiToDisplayName(tr.minPitch)}â€“${midiToDisplayName(tr.maxPitch)}`;
      const polyPct = Math.round(tr.polyRatio * 100);
      const instr = tr.instrument ? ` &bull; ${tr.instrument}` : "";
      div.innerHTML = `
        <div>
          <div style="font-weight:600;">#${idx + 1}: ${tr.name.replace(/</g, "&lt;")}</div>
          <div class="track-meta">${tr.notes.length} notes &bull; ${rangeStr} &bull; ${polyPct}% polyphony${instr}</div>
        </div>
        <input type="checkbox" ${selectedTracks.has(idx) ? "checked" : ""} />
      `;
      div.addEventListener("click", (e: any) => {
        if (e.target.tagName !== "INPUT") {
          if (selectedTracks.has(idx)) selectedTracks.delete(idx);
          else selectedTracks.add(idx);
        } else {
          if (e.target.checked) selectedTracks.add(idx);
          else selectedTracks.delete(idx);
        }
        renderTrackList();
        recomputeMelody(true);
      });
      trackList.appendChild(div);
    });
  }

  function loadMidiBuffer(buffer: ArrayBuffer, filename: string, keepAudioPanel = false) {
    stopPlayback(false);
    if (!keepAudioPanel) {
      audioBox.style.display = "none";
      loadedAudioBuffer = null;
    }
    try {
      currentMidi = parseMidiFile(buffer);
    } catch (err: any) {
      fileSummary.textContent = `Failed to parse MIDI: ${err?.message || err}`;
      return;
    }

    selectedTracks.clear();
    let bestIdx = 0, bestScore = -Infinity;
    currentMidi.tracks.forEach((tr: any, idx: number) => {
      if (tr.melodyScore > bestScore) { bestScore = tr.melodyScore; bestIdx = idx; }
    });
    if (currentMidi.tracks.length > 0) selectedTracks.add(bestIdx);

    const cleanIdent = filename
      .replace(/\.(mid|midi|mp3|wav|ogg|m4a|flac|webm)$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "custom_song";
    txtSongName.value = cleanIdent;
    txtSlotTag.value = cleanIdent.slice(0, 7);

    if (!keepAudioPanel) {
      fileSummary.textContent =
        `Loaded MIDI "${filename}" â€” Format ${currentMidi.format}, ${currentMidi.tracks.length} track(s), ` +
        `${currentMidi.initialBpm} BPM, duration ${formatTime(currentMidi.totalDurationMs)}.`;
    }

    renderTrackList();
    recomputeMelody(true);
  }

  // --- Audio File Loading & Audio->MIDI Transcription Flow ---
  function syncAudioSliderLabels() {
    lblClipStart.textContent = parseFloat(rngClipStart.value).toFixed(1) + "s";
    lblClipDur.textContent = parseFloat(rngClipDur.value).toFixed(1) + "s";
    lblOnset.textContent = parseFloat(rngOnset.value).toFixed(2);
    lblFrame.textContent = parseFloat(rngFrame.value).toFixed(2);
    lblMinNote.textContent = parseInt(rngMinNote.value, 10) + " ms";
  }

  function applyCachedTranscriptionToMidi() {
    const engine = selAudioEngine.value;
    const onsetThresh = parseFloat(rngOnset.value) || 0.45;
    const frameThresh = parseFloat(rngFrame.value) || 0.30;
    const minNoteMs = parseInt(rngMinNote.value, 10) || 70;
    let extractedNotes: any[] = [];

    if (engine === "basicPitch" && cachedBasicPitch) {
      const { mod, frames, onsets, contours } = cachedBasicPitch;
      const minFrames = Math.max(2, Math.round(minNoteMs / 11.6));
      const poly = mod.outputToNotesPoly(frames, onsets, onsetThresh, frameThresh, minFrames);
      const withBends = mod.addPitchBendsToNoteEvents ? mod.addPitchBendsToNoteEvents(contours, poly) : poly;
      const timed = mod.noteFramesToTime(withBends);
      extractedNotes = timed.map((n: any) => ({
        startSec: n.startTimeSeconds,
        durationSec: n.durationSeconds,
        midi: n.pitchMidi,
        amplitude: n.amplitude ?? 0.8
      }));
    } else if (engine === "yin" && cachedYin) {
      extractedNotes = yinFramesToNotes(cachedYin.data, frameThresh, onsetThresh, minNoteMs);
    } else {
      return;
    }

    if (extractedNotes.length === 0) {
      audioStatus.textContent = "0 notes met current thresholds â€” try lowering Onset Threshold or Confidence.";
      btnDownloadMid.disabled = true;
      return;
    }

    lastTranscribedSmf = encodeNotesToSmfBuffer(extractedNotes, 120, loadedAudioBaseName, 80);
    btnDownloadMid.disabled = false;
    audioStatus.textContent =
      `Transcribed ${extractedNotes.length} MIDI notes (${engine === "basicPitch" ? "Spotify Basic Pitch AI" : "Offline YIN DSP"}). ` +
      `Crop below before saving to a key slot, or click "Download .mid".`;
    loadMidiBuffer(lastTranscribedSmf, `${loadedAudioBaseName}.mid`, true);
  }

  async function runAudioTranscription() {
    if (!loadedAudioBuffer) return;
    stopPlayback(false);
    const engine = selAudioEngine.value;
    const filterMode = selAudioFilter.value;
    const startSec = parseFloat(rngClipStart.value) || 0;
    const durSec = parseFloat(rngClipDur.value) || 30;
    const sliceKey = `${startSec.toFixed(2)}:${durSec.toFixed(2)}:${filterMode}`;

    btnTranscribe.disabled = true;
    try {
      audioStatus.textContent = "Resampling & filtering audio slice to 22,050 Hz mono...";
      const mono22k = await renderMono22050Slice(loadedAudioBuffer, startSec, durSec, filterMode === "melody");

      if (engine === "basicPitch") {
        audioProgressWrap.style.display = "block";
        audioProgressBar.style.width = "4%";
        audioStatus.textContent = "Loading Spotify Basic Pitch neural model (~1 MB from CDN)...";
        try {
          const { mod, instance } = await loadBasicPitchLibrary();
          const frames: any[] = [], onsets: any[] = [], contours: any[] = [];
          audioStatus.textContent = "Running Basic Pitch neural transcription in browser...";
          await instance.evaluateModel(
            mono22k,
            (f: any, o: any, c: any) => {
              frames.push(...f);
              onsets.push(...o);
              contours.push(...c);
            },
            (pct: number) => {
              const p = Math.max(5, Math.min(100, Math.round(pct * 100)));
              audioProgressBar.style.width = `${p}%`;
              audioStatus.textContent = `Transcribing with Spotify Basic Pitch: ${p}%...`;
            }
          );
          cachedBasicPitch = { key: sliceKey, mod, frames, onsets, contours };
          audioProgressWrap.style.display = "none";
          applyCachedTranscriptionToMidi();
        } catch (cdnErr: any) {
          console.warn("Basic Pitch CDN/WebGL error, falling back to offline YIN DSP:", cdnErr);
          audioProgressWrap.style.display = "none";
          selAudioEngine.value = "yin";
          audioStatus.textContent = `Basic Pitch unavailable (${cdnErr?.message || cdnErr}); falling back to Offline YIN Pitch Tracker...`;
          cachedYin = { key: sliceKey, data: runYinPitchFrames(mono22k) };
          applyCachedTranscriptionToMidi();
        }
      } else {
        audioStatus.textContent = "Running Offline YIN fundamental pitch tracker...";
        await new Promise((r) => setTimeout(r, 15));
        cachedYin = { key: sliceKey, data: runYinPitchFrames(mono22k) };
        applyCachedTranscriptionToMidi();
      }
    } catch (err: any) {
      audioProgressWrap.style.display = "none";
      audioStatus.textContent = `Transcription error: ${err?.message || err}`;
    } finally {
      btnTranscribe.disabled = false;
    }
  }

  async function loadAudioFileBuffer(arrayBuffer: ArrayBuffer, filename: string) {
    stopPlayback(false);
    ensureAudioCtx();
    fileSummary.textContent = `Decoding audio "${filename}"...`;
    try {
      const copyBuf = arrayBuffer.slice(0);
      loadedAudioBuffer = await audioCtx!.decodeAudioData(copyBuf);
    } catch (err: any) {
      fileSummary.textContent = `Could not decode audio file "${filename}": ${err?.message || err}`;
      return;
    }

    loadedAudioBaseName = filename.replace(/\.[^.]+$/, "") || "transcribed_audio";
    cachedBasicPitch = null;
    cachedYin = null;
    lastTranscribedSmf = null;
    btnDownloadMid.disabled = true;

    const totalSec = loadedAudioBuffer.duration;
    rngClipStart.max = String(Math.max(0, Math.floor(totalSec - 1)));
    rngClipStart.value = "0";
    rngClipDur.max = String(Math.max(5, Math.min(120, Math.ceil(totalSec))));
    rngClipDur.value = String(Math.min(30, Math.max(5, Math.ceil(totalSec))));
    syncAudioSliderLabels();

    fileSummary.textContent =
      `Loaded audio "${filename}" â€” ${formatTime(totalSec * 1000)} (${loadedAudioBuffer.sampleRate} Hz, ${loadedAudioBuffer.numberOfChannels} ch).`;
    audioBox.style.display = "flex";

    await runAudioTranscription();
  }

  async function handleDroppedOrPickedFile(file: File | null | undefined) {
    if (!file) return;
    const buf = await file.arrayBuffer();
    const header = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    const isSmf = header.length === 4 &&
      header[0] === 0x4D && header[1] === 0x54 && header[2] === 0x68 && header[3] === 0x64;

    if (isSmf || /\.(mid|midi)$/i.test(file.name)) {
      loadMidiBuffer(buf, file.name, false);
    } else {
      await loadAudioFileBuffer(buf, file.name);
    }
  }

  // --- Event Listeners ---
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("dragover", (e: DragEvent) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e: DragEvent) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleDroppedOrPickedFile(e.dataTransfer?.files?.[0]);
  });
  fileInput.addEventListener("change", () => handleDroppedOrPickedFile(fileInput.files?.[0]));

  btnDemo.addEventListener("click", () => {
    loadMidiBuffer(buildEvangelionDemoMidiBuffer(), "evangelion_intro_demo.mid", false);
  });

  btnAuditionAudio.addEventListener("click", () => {
    if (!loadedAudioBuffer) return;
    if (auditionSource) { stopAuditionClip(); return; }
    stopPlayback(false);
    ensureAudioCtx();
    const s = parseFloat(rngClipStart.value) || 0;
    const d = Math.min(loadedAudioBuffer.duration - s, parseFloat(rngClipDur.value) || 30);
    if (d <= 0) return;
    const src = audioCtx!.createBufferSource();
    src.buffer = loadedAudioBuffer;
    src.connect(audioCtx!.destination);
    src.onended = () => { if (auditionSource === src) stopAuditionClip(); };
    src.start(0, s, d);
    auditionSource = src;
    btnAuditionAudio.textContent = "Stop Audio Clip";
  });

  btnTranscribe.addEventListener("click", () => runAudioTranscription());

  btnDownloadMid.addEventListener("click", () => {
    if (!lastTranscribedSmf) return;
    const blob = new Blob([lastTranscribedSmf], { type: "audio/midi" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${loadedAudioBaseName}.mid`;
    a.click();
    URL.revokeObjectURL(url);
  });

  btnDownloadCroppedMid.addEventListener("click", () => {
    const notes = croppedTimeline.events
      .filter((e) => !e.isRest)
      .map((e) => ({
        startSec: e.startMs / 1000,
        durationSec: e.durationMs / 1000,
        midi: e.midi,
        amplitude: 0.85
      }));
    if (!notes.length) return;
    const buf = encodeNotesToSmfBuffer(notes, fullTimeline.baseBpm, txtSongName.value || "cropped_song", 80);
    const blob = new Blob([buf], { type: "audio/midi" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(txtSongName.value || "cropped_song").replace(/[^a-zA-Z0-9_-]/g, "_")}_cropped.mid`;
    a.click();
    URL.revokeObjectURL(url);
  });

  [rngClipStart, rngClipDur].forEach((ctrl) => {
    ctrl.addEventListener("input", syncAudioSliderLabels);
  });
  [rngOnset, rngFrame, rngMinNote].forEach((ctrl) => {
    ctrl.addEventListener("input", () => {
      syncAudioSliderLabels();
      const sliceKey = `${parseFloat(rngClipStart.value).toFixed(2)}:${parseFloat(rngClipDur.value).toFixed(2)}:${selAudioFilter.value}`;
      if ((selAudioEngine.value === "basicPitch" && cachedBasicPitch?.key === sliceKey) ||
          (selAudioEngine.value === "yin" && cachedYin?.key === sliceKey)) {
        applyCachedTranscriptionToMidi();
      }
    });
  });
  selAudioEngine.addEventListener("change", () => {
    const sliceKey = `${parseFloat(rngClipStart.value).toFixed(2)}:${parseFloat(rngClipDur.value).toFixed(2)}:${selAudioFilter.value}`;
    if ((selAudioEngine.value === "basicPitch" && cachedBasicPitch?.key === sliceKey) ||
        (selAudioEngine.value === "yin" && cachedYin?.key === sliceKey)) {
      applyCachedTranscriptionToMidi();
    }
  });

  [chkIncludeDrums, selPolyMode, rngOctave, rngSpeed, rngGap, chkAutoOctave].forEach((ctrl) => {
    ctrl.addEventListener("input", () => recomputeMelody(false));
    ctrl.addEventListener("change", () => recomputeMelody(false));
  });
  numMaxNotes.addEventListener("input", applyCropToOutputs);
  numMaxNotes.addEventListener("change", applyCropToOutputs);

  // Cropper inputs
  rngCropStart.addEventListener("input", () => setCropBoundsMs(parseFloat(rngCropStart.value) * 1000, cropEndMs));
  numCropStart.addEventListener("change", () => setCropBoundsMs((parseFloat(numCropStart.value) || 0) * 1000, cropEndMs));
  rngCropEnd.addEventListener("input", () => setCropBoundsMs(cropStartMs, parseFloat(rngCropEnd.value) * 1000));
  numCropEnd.addEventListener("change", () => setCropBoundsMs(cropStartMs, (parseFloat(numCropEnd.value) || 0) * 1000));

  btnCropSetStart.addEventListener("click", () => {
    if (lastPlayheadFullMs < cropEndMs - 100) setCropBoundsMs(lastPlayheadFullMs, cropEndMs);
  });
  btnCropSetEnd.addEventListener("click", () => {
    if (lastPlayheadFullMs > cropStartMs + 100) setCropBoundsMs(cropStartMs, lastPlayheadFullMs);
  });
  btnCropFitSlot.addEventListener("click", () => {
    const endMs = findEndMsForMaxQmkNotes(fullTimeline.events, cropStartMs, fullTimeline.baseBpm, slotMaxNotes);
    setCropBoundsMs(cropStartMs, endMs);
  });
  btnCropReset.addEventListener("click", () => setCropBoundsMs(0, fullTimeline.totalMs));

  txtSongName.addEventListener("input", () => {
    cOutput.value = generateQmkCCode(currentQmk, txtSongName.value);
  });

  btnPcPlay.addEventListener("click", () => startRealtimePlayback("pc", 0));
  btnUsbStream.addEventListener("click", () => startRealtimePlayback("usbStream", 0));
  btnUsbUpload.addEventListener("click", () => uploadAndPlayBuffer());
  btnStop.addEventListener("click", () => stopPlayback(true));

  btnExportSlots.addEventListener("click", () => exportAllSlotsJson());
  btnImportSlots.addEventListener("click", () => {
    if (!btnImportSlots.disabled) slotsImportInput.click();
  });
  slotsImportInput.addEventListener("change", async (e: Event) => {
    const file = (e.target as HTMLInputElement | null)?.files?.[0];
    slotsImportInput.value = "";
    if (file) await importSlotsFromJson(file);
  });

  btnCopyC.addEventListener("click", async () => {
    await navigator.clipboard.writeText(cOutput.value);
    const orig = btnCopyC.textContent;
    btnCopyC.textContent = "Copied!";
    setTimeout(() => { btnCopyC.textContent = orig; }, 1400);
  });

  btnDownloadH.addEventListener("click", () => {
    const ident = (txtSongName.value || "custom_midi_song").replace(/[^a-zA-Z0-9_]/g, "_");
    const blob = new Blob([cOutput.value + "\n"], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${ident}.h`;
    a.click();
    URL.revokeObjectURL(url);
  });

  window.addEventListener("keydown", (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName || "";
    if (e.code === "Space" && !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(tag)) {
      if (currentQmk.notes.length > 0) {
        e.preventDefault();
        if (playbackState.active) stopPlayback(true);
        else startRealtimePlayback("pc", 0);
      }
    }
  });

  window.addEventListener("beforeunload", () => {
    if (hidDevice && hidDevice.opened && playbackState.mode === "usbStream") {
      sendHidPacket(CMD_STOP);
    }
  });

  checkEnvironment();
  renderSlotsGrid();
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  return {
    getFirmwareInfo() {
      return {
        connected: Boolean(hidDevice && hidDevice.opened && firmwareProtocolVer > 0),
        protocolVer: firmwareProtocolVer,
        flashKb: firmwareFlashKb,
      };
    },
    async rebootToBootloader() {
      if (!hidDevice || !hidDevice.opened || firmwareProtocolVer < 6) return false;
      const ackPromise = new Promise<void>((resolve) => {
        if (pendingBootloaderAck) {
          clearTimeout(pendingBootloaderAck.timer);
          pendingBootloaderAck.resolve();
        }
        const timer = setTimeout(() => {
          pendingBootloaderAck = null;
          resolve();
        }, 600);
        pendingBootloaderAck = { resolve, timer };
      });
      const sent = await sendHidPacket(CMD_BOOTLOADER, [0xB0, 0x07]);
      if (!sent) {
        if (pendingBootloaderAck) {
          clearTimeout(pendingBootloaderAck.timer);
          pendingBootloaderAck = null;
        }
        return false;
      }
      await ackPromise;
      return true;
    },
  };
})();
}
