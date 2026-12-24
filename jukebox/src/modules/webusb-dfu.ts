// Effect-based STM32 DfuSe Flasher over WebUSB (preserves top 10KB Jukebox song slots)
import { Cause, Context, Data, Effect, Layer, Queue, Stream } from "effect";

const STM32_DFU_VID = 0x0483;
const STM32_DFU_PID = 0xdf11;
const FLASH_BASE = 0x08000000;
const PAGE_SIZE = 2048;
const SONG_SLOTS_BYTES = 10 * 1024; // Top 10KB preserved (128KB: 0x0801D800..0x0801FFFF, 256KB: 0x0803D800..0x0803FFFF)
const TRANSFER_SIZE = 2048;

const DFU_DNLOAD = 1;
const DFU_GETSTATUS = 3;
const DFU_CLRSTATUS = 4;
const DFU_STATE_DFU_IDLE = 2;
const DFU_STATE_DFU_DNLOAD_IDLE = 5;
const DFU_STATE_DFU_MANIFEST = 7;
const DFU_STATE_DFU_MANIFEST_WAIT_RESET = 8;
const DFU_STATE_DFU_ERROR = 10;

export class DfuError extends Data.TaggedError("DfuError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type DfuEvent =
  | { readonly _tag: "Log"; readonly line: string }
  | { readonly _tag: "Progress"; readonly pct: number; readonly step: string };

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function dfuRawCrc32(bytes: Uint8Array, end: number): number {
  let crc = 0xffffffff;
  for (let i = 0; i < end; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

export function isWebUsbSupported(): boolean {
  return typeof navigator !== "undefined" && Boolean(navigator.usb);
}

function toDfuError(fallback: string) {
  return (cause: unknown) =>
    cause instanceof DfuError
      ? cause
      : new DfuError({
          message: cause instanceof Error ? cause.message : fallback,
          cause,
        });
}

export function stripDfuSuffixEffect(
  rawBytes: Uint8Array,
  log: (line: string) => void = () => {}
): Effect.Effect<Uint8Array, DfuError> {
  return Effect.try({
    try: () => {
      if (rawBytes.length >= 16) {
        const off = rawBytes.length - 16;
        const isUfd =
          rawBytes[off + 8] === 0x55 &&
          rawBytes[off + 9] === 0x46 &&
          rawBytes[off + 10] === 0x44 &&
          rawBytes[off + 11] === 0x10;
        if (isUfd) {
          const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
          const vid = view.getUint16(off + 4, true);
          const pid = view.getUint16(off + 2, true);
          const storedCrc = view.getUint32(off + 12, true);
          const calcCrc = dfuRawCrc32(rawBytes, rawBytes.length - 4);
          if (calcCrc !== storedCrc) {
            throw new DfuError({
              message: `DFU suffix CRC mismatch (0x${calcCrc.toString(16)} != 0x${storedCrc.toString(16)})`,
            });
          }
          if (vid !== 0xffff && vid !== 0x3297 && vid !== STM32_DFU_VID) {
            throw new DfuError({
              message: `Unexpected firmware VID 0x${vid.toString(16)} (expected STM32 0x0483 or ZSA 0x3297)`,
            });
          }
          if (vid === STM32_DFU_VID && pid !== 0xffff && pid !== STM32_DFU_PID) {
            throw new DfuError({
              message: `Unexpected STM32 DFU PID 0x${pid.toString(16)} (expected 0xdf11)`,
            });
          }
          log(`Stripped valid DFU 1.1 suffix (VID:0x${vid.toString(16)} PID:0x${pid.toString(16)}, CRC OK)`);
          return rawBytes.subarray(0, off);
        }
      }
      return rawBytes;
    },
    catch: toDfuError("Invalid DFU firmware suffix"),
  });
}

export function findAuthorizedDfuDevice(): Effect.Effect<USBDevice | null> {
  return Effect.gen(function* () {
    if (!isWebUsbSupported() || !navigator.usb) return null;
    const existing = yield* Effect.tryPromise({
      try: () => navigator.usb!.getDevices(),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => [] as USBDevice[]));
    return existing.find((d) => d.vendorId === STM32_DFU_VID && d.productId === STM32_DFU_PID) ?? null;
  });
}

export function waitForAuthorizedDfuDevice(timeoutMs = 2400): Effect.Effect<USBDevice | null> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const dev = yield* findAuthorizedDfuDevice();
      if (dev) return dev;
      yield* Effect.sleep("200 millis");
    }
    return null;
  });
}

export function requestDfuDevice(log: (line: string) => void = () => {}): Effect.Effect<USBDevice, DfuError> {
  return Effect.gen(function* () {
    if (!isWebUsbSupported() || !navigator.usb) {
      return yield* Effect.fail(new DfuError({ message: "WebUSB is not supported in this browser. Use Chrome or Edge." }));
    }
    // Call requestDevice directly before any extra async hop when needed so user activation stays intact.
    const existing = yield* findAuthorizedDfuDevice();
    if (existing) {
      log("Using previously authorized STM32 DFU bootloader (VID 0x0483 / PID 0xDF11).");
      return existing;
    }
    log("Requesting STM32 DFU bootloader (VID 0x0483 / PID 0xDF11)...");
    return yield* Effect.tryPromise({
      try: () =>
        navigator.usb!.requestDevice({
          filters: [{ vendorId: STM32_DFU_VID, productId: STM32_DFU_PID }],
        }),
      catch: toDfuError("USB device selection cancelled"),
    });
  });
}

interface DfuStatus {
  readonly status: number;
  readonly pollMs: number;
  readonly state: number;
}

function getStatus(dev: USBDevice, iface: number): Effect.Effect<DfuStatus, DfuError> {
  return Effect.gen(function* () {
    const res = yield* Effect.tryPromise({
      try: () =>
        dev.controlTransferIn(
          { requestType: "class", recipient: "interface", request: DFU_GETSTATUS, value: 0, index: iface },
          6
        ),
      catch: toDfuError("DFU_GETSTATUS transfer failed"),
    });
    if (res.status !== "ok" || !res.data || res.data.byteLength < 6) {
      return yield* Effect.fail(new DfuError({ message: `DFU_GETSTATUS failed (${res.status})` }));
    }
    return {
      status: res.data.getUint8(0),
      pollMs: res.data.getUint8(1) | (res.data.getUint8(2) << 8) | (res.data.getUint8(3) << 16),
      state: res.data.getUint8(4),
    };
  });
}

function clearErrorIfNeeded(dev: USBDevice, iface: number): Effect.Effect<DfuStatus, DfuError> {
  return Effect.gen(function* () {
    let st = yield* getStatus(dev, iface);
    if (st.state === DFU_STATE_DFU_ERROR) {
      yield* Effect.tryPromise({
        try: () =>
          dev.controlTransferOut({
            requestType: "class",
            recipient: "interface",
            request: DFU_CLRSTATUS,
            value: 0,
            index: iface,
          }),
        catch: toDfuError("DFU_CLRSTATUS failed"),
      });
      st = yield* getStatus(dev, iface);
    }
    return st;
  });
}

function dnload(dev: USBDevice, iface: number, blockNum: number, data: Uint8Array): Effect.Effect<DfuStatus, DfuError> {
  return Effect.gen(function* () {
    const res = yield* Effect.tryPromise({
      try: () =>
        dev.controlTransferOut(
          { requestType: "class", recipient: "interface", request: DFU_DNLOAD, value: blockNum, index: iface },
          data.slice()
        ),
      catch: toDfuError(`DFU_DNLOAD block ${blockNum} failed`),
    });
    if (res.status !== "ok") {
      return yield* Effect.fail(new DfuError({ message: `DFU_DNLOAD block ${blockNum} failed (${res.status})` }));
    }
    let st = yield* getStatus(dev, iface);
    let guard = 0;
    while (
      st.state !== DFU_STATE_DFU_DNLOAD_IDLE &&
      st.state !== DFU_STATE_DFU_IDLE &&
      st.state !== DFU_STATE_DFU_MANIFEST &&
      st.state !== DFU_STATE_DFU_MANIFEST_WAIT_RESET
    ) {
      if (st.state === DFU_STATE_DFU_ERROR) {
        return yield* Effect.fail(new DfuError({ message: `DFU error status=${st.status} during block ${blockNum}` }));
      }
      if (++guard > 200) {
        return yield* Effect.fail(new DfuError({ message: "DFU status poll timeout" }));
      }
      yield* Effect.sleep(`${Math.max(5, st.pollMs || 10)} millis`);
      st = yield* getStatus(dev, iface);
    }
    return st;
  });
}

function dfuseCmd(opcode: number, addr: number): Uint8Array {
  const buf = new Uint8Array(5);
  buf[0] = opcode;
  new DataView(buf.buffer).setUint32(1, addr, true);
  return buf;
}

function detectFlashBytes(alt: USBAlternateInterface | undefined, fallbackFlashKb?: number): number {
  const name = alt?.interfaceName || "";
  const m = name.match(/(\d+)\s*\*\s*(\d+)\s*K/i);
  if (m) {
    const pages = parseInt(m[1], 10);
    const pageKb = parseInt(m[2], 10);
    const totalKb = pages * pageKb;
    if (totalKb === 64 || totalKb === 128 || totalKb === 256 || totalKb === 512) {
      return totalKb * 1024;
    }
  }
  if (
    fallbackFlashKb === 64 ||
    fallbackFlashKb === 128 ||
    fallbackFlashKb === 256 ||
    fallbackFlashKb === 512
  ) {
    return fallbackFlashKb * 1024;
  }
  return 128 * 1024;
}

function findDfuInterface(dev: USBDevice): { iface: number; alt: number; altObj?: USBAlternateInterface } {
  const cfg = dev.configuration;
  if (!cfg) return { iface: 0, alt: 0 };
  for (const intf of cfg.interfaces) {
    const exact = intf.alternates.find(
      (a) => a.interfaceClass === 0xfe && a.interfaceSubclass === 0x01 && a.alternateSetting === 0
    );
    if (exact) return { iface: intf.interfaceNumber, alt: exact.alternateSetting, altObj: exact };
  }
  for (const intf of cfg.interfaces) {
    for (const alt of intf.alternates) {
      if (alt.interfaceClass === 0xfe && alt.interfaceSubclass === 0x01) {
        return { iface: intf.interfaceNumber, alt: alt.alternateSetting, altObj: alt };
      }
    }
  }
  return { iface: 0, alt: 0 };
}

export interface FlashOptions {
  readonly device?: USBDevice;
  readonly flashKb?: number;
}

export function flashBinViaWebUsbEffect(
  arrayBuffer: ArrayBuffer,
  options: FlashOptions,
  emit: (event: DfuEvent) => void
): Effect.Effect<void, DfuError> {
  return Effect.gen(function* () {
    if (!isWebUsbSupported() || !navigator.usb) {
      return yield* Effect.fail(new DfuError({ message: "WebUSB is not supported in this browser. Use Chrome or Edge." }));
    }
    const raw = new Uint8Array(arrayBuffer);
    const fw = yield* stripDfuSuffixEffect(raw, (line) => emit({ _tag: "Log", line }));
    if (fw.length === 0) {
      return yield* Effect.fail(new DfuError({ message: "Firmware file is empty." }));
    }

    const dev = options.device ?? (yield* requestDfuDevice((line) => emit({ _tag: "Log", line })));

    yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        if (!dev.opened) {
          yield* Effect.tryPromise({
            try: () => dev.open(),
            catch: toDfuError("Failed to open STM32 DFU USB device"),
          });
        }
        return dev;
      }),
      (openDev) =>
        Effect.gen(function* () {
          if (!openDev.configuration) {
            yield* Effect.tryPromise({
              try: () => openDev.selectConfiguration(1),
              catch: toDfuError("Failed to select USB configuration"),
            });
          }
          const { iface, alt, altObj } = findDfuInterface(openDev);
          yield* Effect.tryPromise({
            try: () => openDev.claimInterface(iface),
            catch: toDfuError("Failed to claim DFU interface"),
          });
          yield* Effect.tryPromise({
            try: () => openDev.selectAlternateInterface(iface, alt),
            catch: toDfuError("Failed to select DFU alternate interface"),
          });
          yield* clearErrorIfNeeded(openDev, iface);

          const flashBytes = detectFlashBytes(altObj, options.flashKb);
          const songSlotsStart = FLASH_BASE + flashBytes - SONG_SLOTS_BYTES;
          const songSlotsEnd = FLASH_BASE + flashBytes - 1;
          const maxAppBytes = songSlotsStart - FLASH_BASE;
          if (fw.length > maxAppBytes) {
            return yield* Effect.fail(
              new DfuError({
                message: `Firmware too large (${fw.length} B > ${maxAppBytes} B limit for ${flashBytes / 1024}KB flash) — would overwrite Jukebox song slots at 0x${songSlotsStart.toString(16).toUpperCase()}!`,
              })
            );
          }

          const numPages = Math.ceil(fw.length / PAGE_SIZE);
          emit({
            _tag: "Log",
            line: `Erasing ${numPages} × 2KB pages (0x08000000..0x${(FLASH_BASE + numPages * PAGE_SIZE - 1).toString(16).toUpperCase()})...`,
          });
          emit({
            _tag: "Log",
            line: `Preserving Jukebox song slots on ${flashBytes / 1024}KB flash at 0x${songSlotsStart.toString(16).toUpperCase()}..0x${songSlotsEnd.toString(16).toUpperCase()} (top 10KB untouched).`,
          });
          for (let p = 0; p < numPages; p++) {
            const addr = FLASH_BASE + p * PAGE_SIZE;
            yield* dnload(openDev, iface, 0, dfuseCmd(0x41, addr));
            emit({ _tag: "Progress", pct: Math.round(((p + 1) / numPages) * 40), step: `Erasing page ${p + 1}/${numPages}` });
          }

          emit({ _tag: "Log", line: `Writing ${fw.length} bytes...` });
          const totalBlocks = Math.ceil(fw.length / TRANSFER_SIZE);
          for (let b = 0; b < totalBlocks; b++) {
            const off = b * TRANSFER_SIZE;
            const addr = FLASH_BASE + off;
            const chunk = fw.subarray(off, Math.min(off + TRANSFER_SIZE, fw.length));
            yield* dnload(openDev, iface, 0, dfuseCmd(0x21, addr));
            yield* dnload(openDev, iface, 2, chunk);
            emit({
              _tag: "Progress",
              pct: 40 + Math.round(((b + 1) / totalBlocks) * 55),
              step: `Writing block ${b + 1}/${totalBlocks}`,
            });
          }

          emit({ _tag: "Log", line: "Exiting DFU & rebooting Moonlander..." });
          yield* dnload(openDev, iface, 0, dfuseCmd(0x21, FLASH_BASE));
          yield* Effect.tryPromise({
            try: () =>
              openDev.controlTransferOut(
                { requestType: "class", recipient: "interface", request: DFU_DNLOAD, value: 0, index: iface },
                new Uint8Array(0)
              ),
            catch: toDfuError("DFU exit transfer failed"),
          });
          yield* getStatus(openDev, iface).pipe(Effect.ignore);
          emit({ _tag: "Progress", pct: 100, step: "Flash complete! Keyboard rebooting." });
          emit({ _tag: "Log", line: "FLASH OK — Moonlander rebooted with Jukebox slots intact." });
        }),
      (openDev) => Effect.tryPromise({ try: () => openDev.close(), catch: () => undefined }).pipe(Effect.ignore)
    );
  });
}

export function flashBinViaWebUsbStream(
  arrayBuffer: ArrayBuffer,
  options: FlashOptions = {}
): Stream.Stream<DfuEvent, DfuError> {
  return Stream.callback<DfuEvent, DfuError>((queue) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkScoped(
        flashBinViaWebUsbEffect(arrayBuffer, options, (ev) => {
          Queue.offerUnsafe(queue, ev);
        }).pipe(
          Effect.match({
            onSuccess: () => {
              Queue.endUnsafe(queue);
            },
            onFailure: (err) => {
              Queue.failCauseUnsafe(queue, Cause.fail(err));
            },
          })
        )
      );
      void fiber;
    })
  );
}

export interface WebUsbDfuShape {
  readonly isSupported: () => boolean;
  readonly findAuthorized: () => Effect.Effect<USBDevice | null>;
  readonly waitForAuthorized: (timeoutMs?: number) => Effect.Effect<USBDevice | null>;
  readonly requestDevice: (log?: (line: string) => void) => Effect.Effect<USBDevice, DfuError>;
  readonly flashStream: (arrayBuffer: ArrayBuffer, options?: FlashOptions) => Stream.Stream<DfuEvent, DfuError>;
}

export class WebUsbDfuService extends Context.Service<WebUsbDfuService, WebUsbDfuShape>()(
  "studio/WebUsbDfuService"
) {}

export const WebUsbDfuLive = Layer.succeed(WebUsbDfuService, {
  isSupported: isWebUsbSupported,
  findAuthorized: findAuthorizedDfuDevice,
  waitForAuthorized: waitForAuthorizedDfuDevice,
  requestDevice: requestDfuDevice,
  flashStream: flashBinViaWebUsbStream,
});
