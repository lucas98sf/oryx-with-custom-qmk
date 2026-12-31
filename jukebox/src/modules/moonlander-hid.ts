// Effect-based WebHID transport for ZSA Moonlander Jukebox v6 wire protocol
import { Context, Data, Effect, Layer, Queue, Schema, Stream } from "effect";
import type { QmkNote } from "./midi-audio";
import { slotKeyLabel } from "./midi-audio";

const ZSA_VID = 0x3297;
const RAW_USAGE_PAGE = 0xff60;
const RAW_USAGE_ID = 0x61;
const RAW_EPSIZE = 32;

const MAGIC_0 = 0xae;
const MAGIC_1 = 0x56;
const CMD_PING = 0x01;
const CMD_TONE = 0x02;
const CMD_STOP = 0x03;
const CMD_BUF_CLEAR = 0x04;
const CMD_BUF_APPEND = 0x05;
const CMD_BUF_PLAY = 0x06;
const CMD_SLOT_SAVE = 0x07;
const CMD_SLOT_PLAY = 0x08;
const CMD_SLOT_CLEAR = 0x09;
const CMD_SLOT_INFO = 0x0a;
const CMD_SLOT_SWAP = 0x0b;
const CMD_SLOT_READ = 0x0c;
const CMD_BOOTLOADER = 0x0d;

export const MAX_SLOTS_UI = 10;
export const SLOT_MAX_NOTES_DEFAULT = 252;

export class HidError extends Data.TaggedError("HidError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const SlotInfoSchema = Schema.Struct({
  index: Schema.Number,
  valid: Schema.Boolean,
  noteCount: Schema.Number,
  bpm: Schema.Number,
  loop: Schema.Boolean,
  title: Schema.String,
});

export type SlotInfo = typeof SlotInfoSchema.Type;

export const HidStateSchema = Schema.Struct({
  connected: Schema.Boolean,
  statusText: Schema.String,
  badgeClass: Schema.Literals(["ok", "warn"]),
  buttonText: Schema.String,
  protocolVer: Schema.Number,
  flashKb: Schema.Number,
  fwLabel: Schema.String,
  activeSlotCount: Schema.Number,
  slotMaxNotes: Schema.Number,
  slots: Schema.Array(SlotInfoSchema),
  lastMessage: Schema.String,
});

export type HidState = typeof HidStateSchema.Type;

function makeEmptySlots(): SlotInfo[] {
  return Array.from({ length: MAX_SLOTS_UI }, (_, i) => ({
    index: i,
    valid: false,
    noteCount: 0,
    bpm: 120,
    loop: false,
    title: "",
  }));
}

export const initialHidState: HidState = {
  connected: false,
  statusText: "KEYBOARD: DISCONNECTED",
  badgeClass: "warn",
  buttonText: "CONNECT WEB-HID",
  protocolVer: 0,
  flashKb: 0,
  fwLabel: "",
  activeSlotCount: MAX_SLOTS_UI,
  slotMaxNotes: SLOT_MAX_NOTES_DEFAULT,
  slots: makeEmptySlots(),
  lastMessage: "",
};

function makePacket(cmd: number, payload: ReadonlyArray<number> = []): Uint8Array {
  const buf = new Uint8Array(RAW_EPSIZE);
  buf[0] = MAGIC_0;
  buf[1] = MAGIC_1;
  buf[2] = cmd & 0xff;
  for (let i = 0; i < payload.length && i + 3 < RAW_EPSIZE; i++) {
    buf[i + 3] = payload[i] & 0xff;
  }
  return buf;
}

export interface MoonlanderHidShape {
  readonly getSnapshot: () => HidState;
  readonly stateStream: Stream.Stream<HidState>;
  readonly connectOrPing: () => Effect.Effect<void, HidError>;
  readonly autoReconnect: () => Effect.Effect<void>;
  readonly refreshSlots: () => Effect.Effect<void>;
  readonly sendTone: (freqX10: number, durMs: number) => Effect.Effect<boolean>;
  readonly stopPlayback: () => Effect.Effect<boolean>;
  readonly uploadAndPlayRam: (notes: ReadonlyArray<QmkNote>, bpm: number, loop: boolean) => Effect.Effect<void, HidError>;
  readonly saveSlot: (
    slotIdx: number,
    notes: ReadonlyArray<QmkNote>,
    bpm: number,
    loop: boolean,
    tag: string
  ) => Effect.Effect<void, HidError>;
  readonly playSlot: (slotIdx: number) => Effect.Effect<void, HidError>;
  readonly clearSlot: (slotIdx: number) => Effect.Effect<void, HidError>;
  readonly swapSlots: (slotA: number, slotB: number) => Effect.Effect<void, HidError>;
  readonly exportAllSlotsJson: () => Effect.Effect<{ readonly filename: string; readonly json: string; readonly count: number; readonly totalNotes: number }, HidError>;
  readonly importSlotsJson: (jsonText: string) => Effect.Effect<{ readonly okCount: number; readonly total: number; readonly failed: ReadonlyArray<number>; readonly truncatedCount: number }, HidError>;
  readonly rebootToBootloader: () => Effect.Effect<boolean>;
}

export class MoonlanderHidService extends Context.Service<MoonlanderHidService, MoonlanderHidShape>()(
  "studio/MoonlanderHidService"
) {}

export const MoonlanderHidLive = Layer.effect(
  MoonlanderHidService,
  Effect.gen(function* () {
    let hidDevice: HIDDevice | null = null;
    let state: HidState = initialHidState;
    const listeners = new Set<(s: HidState) => void>();

    let pingRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingSlotInfo: { slotIdx: number; resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
    let pendingSlotRead: {
      slotIdx: number;
      startIdx: number;
      resolve: (v: { valid: boolean; notes: Array<[number, number]> }) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;
    let pendingSlotSaveAck: {
      slotIdx: number;
      resolve: (v: { ok: boolean; slotIdx: number; savedNotes: number }) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;
    let pendingBootloaderAck: { resolve: (acked: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;
    let slotRefreshGen = 0;

    function emit(patch: Partial<HidState>): void {
      state = { ...state, ...patch };
      for (const fn of listeners) fn(state);
    }

    function clearPingTimers(): void {
      if (pingRetryTimer) {
        clearTimeout(pingRetryTimer);
        pingRetryTimer = null;
      }
      if (pingTimeoutTimer) {
        clearTimeout(pingTimeoutTimer);
        pingTimeoutTimer = null;
      }
    }

    function clearPendingHidOps(reason = "Keyboard disconnected"): void {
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
        req.resolve(false);
      }
    }

    async function sendRawPacket(cmd: number, payload: ReadonlyArray<number> = []): Promise<boolean> {
      if (!hidDevice || !hidDevice.opened) return false;
      try {
        const pkt = makePacket(cmd, payload);
        await hidDevice.sendReport(0, pkt.slice());
        return true;
      } catch {
        return false;
      }
    }

    async function querySlotInfoAsync(slotIdx: number, timeoutMs = 600): Promise<boolean> {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const replyPromise = new Promise<void>((resolve, reject) => {
            if (pendingSlotInfo) {
              const old = pendingSlotInfo;
              pendingSlotInfo = null;
              clearTimeout(old.timer);
              old.reject(new Error("Superseded slot info"));
            }
            const timer = setTimeout(() => {
              if (pendingSlotInfo && pendingSlotInfo.slotIdx === slotIdx) pendingSlotInfo = null;
              reject(new Error(`Timeout reading slot ${slotIdx + 1} info`));
            }, timeoutMs);
            pendingSlotInfo = { slotIdx, resolve, reject, timer };
          });
          replyPromise.catch(() => {});
          const sent = await sendRawPacket(CMD_SLOT_INFO, [slotIdx]);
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
        } catch {
          if (attempt === 2 || !hidDevice || !hidDevice.opened) return false;
        }
      }
      return false;
    }

    async function refreshAllSlotsAsync(): Promise<void> {
      if (!hidDevice || !hidDevice.opened || state.protocolVer < 2) return;
      const gen = ++slotRefreshGen;
      for (let i = 0; i < state.activeSlotCount; i++) {
        if (gen !== slotRefreshGen || !hidDevice || !hidDevice.opened) return;
        await querySlotInfoAsync(i).catch(() => {});
      }
    }

    function setDisconnected(): void {
      clearPingTimers();
      clearPendingHidOps("Keyboard disconnected");
      hidDevice = null;
      emit({
        ...initialHidState,
        slots: makeEmptySlots(),
      });
    }

    function startPingWatchdog(dev: HIDDevice): void {
      clearPingTimers();
      pingRetryTimer = setTimeout(() => {
        if (hidDevice === dev && dev.opened && state.protocolVer === 0) {
          void sendRawPacket(CMD_PING);
        }
      }, 650);
      pingTimeoutTimer = setTimeout(() => {
        if (hidDevice === dev && dev.opened && state.protocolVer === 0) {
          emit({
            statusText: "Connected (no Jukebox reply — flash latest firmware)",
            badgeClass: "warn",
            buttonText: "RECONNECT MOONLANDER",
          });
        }
      }, 2200);
    }

    async function attachDevice(dev: HIDDevice): Promise<void> {
      if (!dev.opened) await dev.open();
      hidDevice = dev;
      emit({
        connected: true,
        protocolVer: 0,
        flashKb: 0,
        fwLabel: "",
        statusText: `Connected: ${dev.productName || "ZSA Keyboard"} (pinging...)`,
        badgeClass: "warn",
        buttonText: "RECONNECT MOONLANDER",
      });

      dev.oninputreport = (ev: HIDInputReportEvent) => {
        const data = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
        if (data.length < 4 || data[0] !== MAGIC_0 || data[1] !== MAGIC_1) return;

        if (data[2] === 0x81 && data.length >= 9) {
          clearPingTimers();
          const protoVer = data[3];
          const maxNotes = data[7] | (data[8] << 8);
          let fwLabel = "";
          for (let k = 15; k < Math.min(31, data.length) && data[k] >= 0x20 && data[k] <= 0x7e; k++) {
            fwLabel += String.fromCharCode(data[k]);
          }
          if (protoVer >= 3 && data.length >= 15) {
            const count = Math.min(MAX_SLOTS_UI, data[9] || 10);
            const flashKb = data[10] | (data[11] << 8);
            const maxSlotNotes = data[12] || SLOT_MAX_NOTES_DEFAULT;
            emit({
              connected: true,
              protocolVer: protoVer,
              flashKb,
              fwLabel,
              activeSlotCount: count,
              slotMaxNotes: maxSlotNotes,
              statusText: `Moonlander Ready (v${protoVer}, ${flashKb}KB Flash, ${count} Slots)`,
              badgeClass: "ok",
              buttonText: "RECONNECT / REFRESH",
            });
            void refreshAllSlotsAsync();
          } else if (protoVer === 2 && data.length >= 13) {
            const flashKb = data[10] | (data[11] << 8);
            const maxSlotNotes = data[12] || SLOT_MAX_NOTES_DEFAULT;
            emit({
              connected: true,
              protocolVer: protoVer,
              flashKb,
              fwLabel,
              activeSlotCount: 4,
              slotMaxNotes: maxSlotNotes,
              statusText: `Moonlander Ready (v2, ${flashKb}KB Flash, 4 Slots)`,
              badgeClass: "ok",
              buttonText: "RECONNECT / REFRESH",
            });
            void refreshAllSlotsAsync();
          } else {
            emit({
              connected: true,
              protocolVer: protoVer,
              flashKb: 0,
              fwLabel,
              activeSlotCount: 0,
              statusText: `Moonlander Ready (v${protoVer}, ${maxNotes}-note RAM)`,
              badgeClass: "ok",
              buttonText: "RECONNECT / REFRESH",
            });
          }
        } else if (data[2] === 0x8a && data.length >= 17) {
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
            const nextSlots = state.slots.map((s) =>
              s.index === sIdx ? { index: sIdx, valid, noteCount, bpm, loop, title } : s
            );
            emit({ slots: nextSlots });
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
          const msg = ok
            ? savedNotes > 0
              ? `Saved ${savedNotes} notes to Slot ${sIdx + 1} — press MO(1) + ${keyLbl} anytime on your keyboard!`
              : `Cleared Slot ${sIdx + 1}.`
            : `Flash write failed for Slot ${sIdx + 1}.`;
          emit({ lastMessage: msg });
          void refreshAllSlotsAsync();
        } else if (data[2] === 0x8b && data.length >= 8) {
          const ok = data[3] === 0;
          const slotA = data[4];
          const slotB = data[5];
          const msg = ok
            ? `Swapped Slot ${slotA + 1} (MO(1)+${slotKeyLabel(slotA)}) \u2194 Slot ${slotB + 1} (MO(1)+${slotKeyLabel(slotB)}).`
            : `Failed to swap Slot ${slotA + 1} and Slot ${slotB + 1}.`;
          emit({ lastMessage: msg });
          void refreshAllSlotsAsync();
        } else if (data[2] === 0x8c && data.length >= 8) {
          const sIdx = data[3];
          const startIdx = data[4] | (data[5] << 8);
          const count = Math.min(6, data[6]);
          const valid = data[7] === 1;
          const notes: Array<[number, number]> = [];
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
        } else if (data[2] === 0x8d) {
          if (pendingBootloaderAck) {
            const req = pendingBootloaderAck;
            pendingBootloaderAck = null;
            clearTimeout(req.timer);
            req.resolve(true);
          }
        }
      };

      const sent = await sendRawPacket(CMD_PING);
      if (sent) startPingWatchdog(dev);
    }

    async function uploadNotesToRamAsync(notes: ReadonlyArray<QmkNote>): Promise<boolean> {
      await sendRawPacket(CMD_BUF_CLEAR);
      await new Promise((r) => setTimeout(r, 15));
      for (let i = 0; i < notes.length; i += 7) {
        const slice = notes.slice(i, i + 7);
        const payload = [slice.length];
        for (const n of slice) {
          payload.push(n.freqX10 & 0xff, (n.freqX10 >> 8) & 0xff);
          payload.push(n.units & 0xff, (n.units >> 8) & 0xff);
        }
        const ok = await sendRawPacket(CMD_BUF_APPEND, payload);
        if (!ok) return false;
        await new Promise((r) => setTimeout(r, 8));
      }
      return true;
    }

    async function readSlotChunkAsync(slotIdx: number, startIdx: number, timeoutMs = 1500) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const replyPromise = new Promise<{ valid: boolean; notes: Array<[number, number]> }>((resolve, reject) => {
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
          const sent = await sendRawPacket(CMD_SLOT_READ, [
            slotIdx & 0xff,
            startIdx & 0xff,
            (startIdx >> 8) & 0xff,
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

    function waitForSlotSaveAck(slotIdx: number, timeoutMs = 4000) {
      return new Promise<{ ok: boolean; slotIdx: number; savedNotes: number }>((resolve, reject) => {
        clearPendingHidOps("Superseded HID save");
        const timer = setTimeout(() => {
          if (pendingSlotSaveAck && pendingSlotSaveAck.slotIdx === slotIdx) pendingSlotSaveAck = null;
          reject(new Error(`Timed out waiting for Flash save on Slot ${slotIdx + 1}`));
        }, timeoutMs);
        pendingSlotSaveAck = { slotIdx, resolve, reject, timer };
      });
    }

    if (typeof navigator !== "undefined" && navigator.hid) {
      const onDisconnect = (e: HIDConnectionEvent) => {
        if (e.device === hidDevice) setDisconnected();
      };
      navigator.hid.addEventListener("disconnect", onDisconnect);
      yield* Effect.addFinalizer(() => Effect.sync(() => clearPingTimers()));
    }
    if (typeof window !== "undefined") {
      const onBeforeUnload = () => {
        if (hidDevice && hidDevice.opened) void sendRawPacket(CMD_STOP);
      };
      window.addEventListener("beforeunload", onBeforeUnload);
      yield* Effect.addFinalizer(() => Effect.sync(() => window.removeEventListener("beforeunload", onBeforeUnload)));
    }

    const stateStream: Stream.Stream<HidState> = Stream.callback<HidState>((queue) =>
      Effect.gen(function* () {
        Queue.offerUnsafe(queue, state);
        const fn = (next: HidState) => {
          Queue.offerUnsafe(queue, next);
        };
        listeners.add(fn);
        yield* Effect.addFinalizer(() => Effect.sync(() => listeners.delete(fn)));
      })
    );

    const shape: MoonlanderHidShape = {
      getSnapshot: () => state,
      stateStream,

      connectOrPing: () =>
        Effect.tryPromise({
          try: async () => {
            if (typeof navigator === "undefined" || !navigator.hid) {
              throw new HidError({ message: "WebHID requires Chrome or Edge." });
            }
            if (hidDevice && hidDevice.opened && state.protocolVer > 0) {
              const curDev = hidDevice;
              const prevProto = state.protocolVer;
              emit({ protocolVer: 0 });
              const sent = await sendRawPacket(CMD_PING);
              if (sent) {
                const deadline = Date.now() + 850;
                while (Date.now() < deadline && state.protocolVer === 0 && hidDevice === curDev) {
                  await new Promise((r) => setTimeout(r, 50));
                }
                if (state.protocolVer > 0 && hidDevice === curDev) {
                  void refreshAllSlotsAsync();
                  return;
                }
              }
              // Stale handle (e.g. wireless dongle with keyboard unplugged) — drop it so picker can select wired Moonlander
              if (hidDevice === curDev && state.protocolVer === 0) {
                emit({ protocolVer: prevProto });
                try {
                  await curDev.close();
                } catch {}
                setDisconnected();
              }
            }
            if (hidDevice && hidDevice.opened) {
              try {
                await hidDevice.close();
              } catch {}
              setDisconnected();
            }
            // Must invoke requestDevice immediately for Chrome user activation.
            const devices = await navigator.hid.requestDevice({
              filters: [
                { vendorId: ZSA_VID, usagePage: RAW_USAGE_PAGE, usage: RAW_USAGE_ID },
                { usagePage: RAW_USAGE_PAGE, usage: RAW_USAGE_ID },
              ],
            });
            if (devices.length > 0) {
              await attachDevice(devices[0]);
            }
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({
                  message: cause instanceof Error ? cause.message : "WebHID connection failed",
                  cause,
                }),
        }),

      autoReconnect: () =>
        Effect.tryPromise({
          try: async () => {
            if (typeof navigator === "undefined" || !navigator.hid) return;
            const devs = await navigator.hid.getDevices();
            const matches = devs.filter((d) =>
              d.collections?.some((c) => c.usagePage === RAW_USAGE_PAGE && c.usage === RAW_USAGE_ID)
            );
            if (!matches.length) return;
            for (const candidate of matches) {
              await attachDevice(candidate);
              const deadline = Date.now() + 750;
              while (Date.now() < deadline && state.protocolVer === 0 && hidDevice === candidate) {
                await new Promise((r) => setTimeout(r, 50));
              }
              if (state.protocolVer > 0 && hidDevice === candidate) {
                return;
              }
              if (candidate.opened) {
                try {
                  await candidate.close();
                } catch {}
              }
              setDisconnected();
            }
            await attachDevice(matches[0]);
          },
          catch: () => undefined,
        }).pipe(Effect.ignore),

      refreshSlots: () => Effect.promise(() => refreshAllSlotsAsync()),

      sendTone: (freqX10, durMs) =>
        Effect.promise(() =>
          sendRawPacket(CMD_TONE, [
            freqX10 & 0xff,
            (freqX10 >> 8) & 0xff,
            durMs & 0xff,
            (durMs >> 8) & 0xff,
          ])
        ),

      stopPlayback: () => Effect.promise(() => sendRawPacket(CMD_STOP)),

      uploadAndPlayRam: (notes, bpm, loop) =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened) throw new HidError({ message: "Keyboard not connected" });
            const sliced = notes.slice(0, 512);
            await sendRawPacket(CMD_STOP);
            const ok = await uploadNotesToRamAsync(sliced);
            if (!ok) throw new HidError({ message: "USB upload interrupted." });
            await sendRawPacket(CMD_BUF_PLAY, [bpm & 0xff, loop ? 1 : 0]);
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "RAM upload failed", cause }),
        }),

      saveSlot: (slotIdx, notes, bpm, loop, tag) =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened || state.protocolVer < 2) {
              throw new HidError({ message: "Keyboard not ready for Flash slot save." });
            }
            const sliced = notes.slice(0, state.slotMaxNotes);
            while (sliced.length > 0 && sliced[sliced.length - 1].isRest) sliced.pop();
            if (!sliced.length) throw new HidError({ message: "No notes to save." });

            await sendRawPacket(CMD_STOP);
            const ok = await uploadNotesToRamAsync(sliced);
            if (!ok) throw new HidError({ message: "USB upload interrupted before Flash save." });

            await new Promise((r) => setTimeout(r, 15));
            const cleanTag = tag.trim().replace(/[^\x20-\x7e]/g, "").slice(0, 7) || `slot_${slotIdx + 1}`;
            const titleBytes = Array.from({ length: 8 }, (_, k) => (k < cleanTag.length ? cleanTag.charCodeAt(k) : 0));
            await sendRawPacket(CMD_SLOT_SAVE, [slotIdx & 0xff, bpm & 0xff, loop ? 1 : 0, ...titleBytes]);
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "Slot save failed", cause }),
        }),

      playSlot: (slotIdx) =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened || state.protocolVer < 2) {
              throw new HidError({ message: "Keyboard not ready." });
            }
            await sendRawPacket(CMD_SLOT_PLAY, [slotIdx & 0xff]);
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "Slot play failed", cause }),
        }),

      clearSlot: (slotIdx) =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened || state.protocolVer < 2) {
              throw new HidError({ message: "Keyboard not ready." });
            }
            await sendRawPacket(CMD_SLOT_CLEAR, [slotIdx & 0xff]);
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "Slot clear failed", cause }),
        }),

      swapSlots: (slotA, slotB) =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened || state.protocolVer < 4) {
              throw new HidError({ message: "Slot swap requires Jukebox v4+." });
            }
            if (slotA === slotB || slotA < 0 || slotB < 0 || slotA >= state.activeSlotCount || slotB >= state.activeSlotCount) {
              return;
            }
            await sendRawPacket(CMD_SLOT_SWAP, [slotA & 0xff, slotB & 0xff]);
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "Slot swap failed", cause }),
        }),

      exportAllSlotsJson: () =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened || state.protocolVer < 5) {
              throw new HidError({ message: "Slot backup requires Jukebox v5+." });
            }
            const saved = state.slots.slice(0, state.activeSlotCount).filter((s) => s.valid);
            if (!saved.length) throw new HidError({ message: "No saved slots to export." });
            const exported = [];
            let totalNotes = 0;
            for (const s of saved) {
              const notes: Array<[number, number]> = [];
              let cursor = 0;
              while (cursor < s.noteCount) {
                const chunk = await readSlotChunkAsync(s.index, cursor);
                if (!chunk.valid || !chunk.notes.length) break;
                for (const pair of chunk.notes) {
                  if (notes.length < s.noteCount) notes.push(pair);
                }
                cursor += chunk.notes.length;
              }
              if (notes.length !== s.noteCount) {
                throw new HidError({ message: `Incomplete read on Slot ${s.index + 1} (got ${notes.length}/${s.noteCount} notes).` });
              }
              totalNotes += notes.length;
              exported.push({
                slot: s.index,
                title: s.title || `slot_${s.index + 1}`,
                bpm: s.bpm,
                loop: Boolean(s.loop),
                notes,
              });
            }
            const payload = {
              format: "moonlander-jukebox-slots",
              version: 1,
              exportedAt: new Date().toISOString(),
              slotCount: state.activeSlotCount,
              slots: exported,
            };
            const stamp = new Date().toISOString().slice(0, 10);
            return {
              filename: `moonlander-jukebox-slots-${stamp}.json`,
              json: JSON.stringify(payload, null, 2) + "\n",
              count: exported.length,
              totalNotes,
            };
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "Export failed", cause }),
        }),

      importSlotsJson: (jsonText) =>
        Effect.tryPromise({
          try: async () => {
            if (!hidDevice || !hidDevice.opened || state.protocolVer < 2) {
              throw new HidError({ message: "Keyboard not connected." });
            }
            let parsed: { slots?: unknown };
            try {
              parsed = JSON.parse(jsonText) as { slots?: unknown };
            } catch {
              throw new HidError({ message: "Invalid JSON file." });
            }
            const rawSlots = Array.isArray(parsed?.slots) ? parsed.slots : null;
            if (!rawSlots) throw new HidError({ message: "Missing 'slots' array in backup JSON." });

            const bySlot = new Map<
              number,
              { slotIdx: number; title: string; bpm: number; loop: boolean; notes: QmkNote[] }
            >();
            let truncatedCount = 0;
            for (const entry of rawSlots) {
              const e = entry as { slot?: unknown; notes?: unknown; bpm?: unknown; loop?: unknown; title?: unknown };
              const slotIdx = Number(e?.slot);
              if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= state.activeSlotCount) continue;
              if (!Array.isArray(e?.notes) || e.notes.length === 0) continue;
              const notes: QmkNote[] = [];
              for (const item of e.notes) {
                if (!Array.isArray(item) || item.length < 2) continue;
                const fx = Math.max(0, Math.min(65535, Math.round(Number(item[0]) || 0)));
                const units = Math.max(1, Math.min(65535, Math.round(Number(item[1]) || 1)));
                notes.push({ isRest: fx === 0, macro: "", freqX10: fx, units });
              }
              if (!notes.length) continue;
              if (notes.length > state.slotMaxNotes) {
                notes.length = state.slotMaxNotes;
                truncatedCount++;
              }
              const bpm = Math.max(20, Math.min(255, Math.round(Number(e.bpm) || 120)));
              const loop = Boolean(e.loop);
              const rawTitle = typeof e.title === "string" ? e.title.trim() : "";
              const title = rawTitle.replace(/[^\x20-\x7e]/g, "").slice(0, 7) || `slot_${slotIdx + 1}`;
              bySlot.set(slotIdx, { slotIdx, title, bpm, loop, notes });
            }

            const toWrite = Array.from(bySlot.values()).sort((a, b) => a.slotIdx - b.slotIdx);
            if (!toWrite.length) {
              throw new HidError({ message: `No valid slots (0–${state.activeSlotCount - 1}) found in backup.` });
            }

            const overwriting = toWrite.filter((w) => state.slots[w.slotIdx]?.valid).map((w) => w.slotIdx + 1);
            const slotList = toWrite.map((w) => `Slot ${w.slotIdx + 1} ("${w.title}", ${w.notes.length} notes)`).join("\n  ");
            const warnLine = overwriting.length ? `\n\nWill overwrite currently saved slot(s): ${overwriting.join(", ")}.` : "";
            const truncLine = truncatedCount ? `\n(${truncatedCount} slot(s) trimmed to ${state.slotMaxNotes} notes.)` : "";
            if (
              typeof window !== "undefined" &&
              !window.confirm(`Restore ${toWrite.length} slot(s) to Moonlander Flash?\n  ${slotList}${warnLine}${truncLine}\n\nUnlisted slots will stay untouched.`)
            ) {
              return { okCount: 0, total: 0, failed: [], truncatedCount: 0 };
            }

            await sendRawPacket(CMD_STOP);
            let okCount = 0;
            const failed: number[] = [];
            for (const w of toWrite) {
              const uploaded = await uploadNotesToRamAsync(w.notes);
              if (!uploaded) throw new HidError({ message: `USB upload interrupted on Slot ${w.slotIdx + 1}.` });
              await new Promise((r) => setTimeout(r, 15));
              const titleBytes = Array.from({ length: 8 }, (_, k) => (k < w.title.length ? w.title.charCodeAt(k) : 0));
              const ackPromise = waitForSlotSaveAck(w.slotIdx);
              ackPromise.catch(() => {});
              const sent = await sendRawPacket(CMD_SLOT_SAVE, [
                w.slotIdx & 0xff,
                w.bpm & 0xff,
                w.loop ? 1 : 0,
                ...titleBytes,
              ]);
              if (!sent) {
                clearPendingHidOps(`Failed sending Flash save for Slot ${w.slotIdx + 1}.`);
                throw new HidError({ message: `Failed sending Flash save for Slot ${w.slotIdx + 1}.` });
              }
              const ack = await ackPromise;
              if (ack.ok) okCount++;
              else failed.push(w.slotIdx + 1);
            }
            await refreshAllSlotsAsync();
            return { okCount, total: toWrite.length, failed, truncatedCount };
          },
          catch: (cause) =>
            cause instanceof HidError
              ? cause
              : new HidError({ message: cause instanceof Error ? cause.message : "Import failed", cause }),
        }),

      rebootToBootloader: () =>
        Effect.tryPromise({
          try: async () => {
            const sendBootloaderToCurrent = async (): Promise<boolean> => {
              const ackPromise = new Promise<boolean>((resolve) => {
                if (pendingBootloaderAck) {
                  clearTimeout(pendingBootloaderAck.timer);
                  pendingBootloaderAck.resolve(false);
                }
                const timer = setTimeout(() => {
                  pendingBootloaderAck = null;
                  resolve(false);
                }, 700);
                pendingBootloaderAck = { resolve, timer };
              });
              const sent = await sendRawPacket(CMD_BOOTLOADER, [0xb0, 0x07]);
              if (!sent) {
                if (pendingBootloaderAck) {
                  clearTimeout(pendingBootloaderAck.timer);
                  pendingBootloaderAck = null;
                }
                return false;
              }
              return await ackPromise;
            };

            if (hidDevice && hidDevice.opened && state.protocolVer >= 6) {
              const acked = await sendBootloaderToCurrent();
              if (acked) {
                // Keyboard is rebooting into STM32 DFU — drop stale HID state immediately so next click won't re-trigger reboot.
                try {
                  await hidDevice.close();
                } catch {}
                setDisconnected();
                return true;
              }
            }

            if (typeof navigator === "undefined" || !navigator.hid) return false;
            const devs = await navigator.hid.getDevices();
            const candidates = devs.filter(
              (d) =>
                d !== hidDevice &&
                d.collections?.some((c) => c.usagePage === RAW_USAGE_PAGE && c.usage === RAW_USAGE_ID)
            );
            for (const cand of candidates) {
              try {
                if (!cand.opened) await cand.open();
                const protoVer = await new Promise<number>((resolve) => {
                  const timer = setTimeout(() => resolve(0), 500);
                  cand.oninputreport = (ev: HIDInputReportEvent) => {
                    const data = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
                    if (data.length >= 4 && data[0] === MAGIC_0 && data[1] === MAGIC_1 && data[2] === 0x81) {
                      clearTimeout(timer);
                      resolve(data[3]);
                    }
                  };
                  void cand.sendReport(0, makePacket(CMD_PING).slice()).catch(() => {
                    clearTimeout(timer);
                    resolve(0);
                  });
                });
                if (protoVer >= 6) {
                  const acked = await new Promise<boolean>((resolve) => {
                    const timer = setTimeout(() => resolve(false), 700);
                    cand.oninputreport = (ev: HIDInputReportEvent) => {
                      const data = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
                      if (data.length >= 4 && data[0] === MAGIC_0 && data[1] === MAGIC_1 && data[2] === 0x8d) {
                        clearTimeout(timer);
                        resolve(true);
                      }
                    };
                    void cand.sendReport(0, makePacket(CMD_BOOTLOADER, [0xb0, 0x07]).slice()).catch(() => {
                      clearTimeout(timer);
                      resolve(false);
                    });
                  });
                  await cand.close().catch(() => {});
                  if (acked) {
                    if (hidDevice && hidDevice.opened) {
                      await hidDevice.close().catch(() => {});
                    }
                    setDisconnected();
                    return true;
                  }
                } else {
                  await cand.close().catch(() => {});
                }
              } catch {}
            }

            // No authorized HID device ACKed bootloader reboot — clear stale handle (e.g. Dongle with keyboard unplugged).
            if (hidDevice && hidDevice.opened) {
              await hidDevice.close().catch(() => {});
              setDisconnected();
            }
            return false;
          },
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false)),
    };

    return shape;
  })
);
