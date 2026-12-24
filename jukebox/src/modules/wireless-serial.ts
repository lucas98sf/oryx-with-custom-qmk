// Effect + effect/ui Web Serial 115200 client for Wireless Host (UART0) and Dongle (TinyUSB CDC)
import { Context, Data, Effect, Layer, Queue, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

export class SerialError extends Data.TaggedError("SerialError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface GifBinaryProviderShape {
  readonly buildZgifBinary: (target: "host" | "dongle") => Uint8Array | null;
}

export class GifBinaryProvider extends Context.Service<GifBinaryProvider, GifBinaryProviderShape>()(
  "studio/GifBinaryProvider"
) {}

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function ieeeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function generateAesKeyHex(): string {
  const key = new Uint8Array(16);
  crypto.getRandomValues(key);
  return Array.from(key, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
}

export interface BoardInfo {
  readonly role: "host" | "dongle";
  readonly mode: string;
  readonly mac: string;
  readonly peer: string;
  readonly enc: boolean;
  readonly auto_eco?: number;
  readonly eco?: boolean;
  readonly usb?: boolean;
  readonly bat_pct?: number;
  readonly bat_mv?: number;
  readonly usb_mv?: number;
  readonly bios?: boolean;
  readonly custom_gif?: boolean;
  readonly gif_max?: number;
  readonly w?: number;
  readonly h?: number;
}

interface PendingBoards {
  host: SerialPort | null;
  dongle: SerialPort | null;
}

function formatBoardInfo(info: BoardInfo): string {
  const parts = [
    info.role.toUpperCase(),
    `MAC ${info.mac}`,
    `PEER ${info.peer}`,
    info.enc ? "AES-128" : "OPEN",
  ];
  if (typeof info.usb === "boolean") {
    parts.push(
      info.usb
        ? `USB (${((info.usb_mv ?? 0) / 1000).toFixed(2)}V)`
        : `BAT ${info.bat_pct ?? 0}% (${((info.bat_mv ?? 0) / 1000).toFixed(2)}V)`
    );
  }
  if (typeof info.bios === "boolean") {
    parts.push(info.bios ? "BIOS BOOT" : "NORMAL USB");
  }
  parts.push(`${info.custom_gif ? "CUSTOM ZGIF" : "BUILT-IN"} (${info.w ?? 0}×${info.h ?? 0})`);
  return parts.join(" | ");
}

function classifyPortByVid(port: SerialPort): "host" | "dongle" | null {
  const vid = port?.getInfo?.().usbVendorId;
  if (vid === 0x1a86) return "host";
  if (vid === 0x3297 || vid === 0x303a) return "dongle";
  return null;
}

function toSerialError(fallback: string) {
  return (cause: unknown) =>
    cause instanceof SerialError
      ? cause
      : new SerialError({
          message: cause instanceof Error ? cause.message : fallback,
          cause,
        });
}

class SerialSession {
  readonly port: SerialPort;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private readLoopActive = false;
  private lineBuf = "";
  private pendingResolve: ((line: string) => void) | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(port: SerialPort) {
    this.port = port;
  }

  async open(baudRate = 115200): Promise<void> {
    await this.port.open({ baudRate });
    const vid = this.port.getInfo?.().usbVendorId;
    if (this.port.setSignals) {
      if (vid === 0x1a86) {
        await this.port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});
      } else {
        await this.port.setSignals({ dataTerminalReady: true, requestToSend: false }).catch(() => {});
      }
    }
    this.reader = this.port.readable ? this.port.readable.getReader() : null;
    this.writer = this.port.writable ? this.port.writable.getWriter() : null;
    this.startReadLoop();
  }

  async queryInfo(retries = 6): Promise<BoardInfo> {
    let lastErr: unknown = new Error("No INFO reply");
    for (let i = 0; i < retries; i++) {
      try {
        const raw = await this.sendCmd("INFO", 900);
        return JSON.parse(raw) as BoardInfo;
      } catch (err) {
        lastErr = err;
        if (i < retries - 1) await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private startReadLoop(): void {
    this.readLoopActive = true;
    const dec = new TextDecoder();
    void (async () => {
      try {
        while (this.readLoopActive && this.reader) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) {
            this.lineBuf += dec.decode(value, { stream: true });
            const parts = this.lineBuf.split(/\r?\n/);
            this.lineBuf = parts.pop() || "";
            for (const p of parts) {
              const clean = p.trim();
              if ((clean.startsWith("OK ") || clean.startsWith("ERR ")) && this.pendingResolve) {
                const res = this.pendingResolve;
                this.pendingResolve = null;
                if (this.pendingTimer) {
                  clearTimeout(this.pendingTimer);
                  this.pendingTimer = null;
                }
                res(clean);
              }
            }
          }
        }
      } catch {
        // Port closed
      } finally {
        this.readLoopActive = false;
      }
    })();
  }

  async sendCmd(cmd: string, timeoutMs = 4000): Promise<string> {
    if (!this.writer) throw new Error("Not connected");
    if (this.pendingResolve) throw new Error("Another serial command is in flight");
    const enc = new TextEncoder();
    const wait = new Promise<string>((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingTimer = setTimeout(() => {
        this.pendingResolve = null;
        reject(new Error(`Timeout waiting for reply to: ${cmd.split(" ")[0]}`));
      }, timeoutMs);
    });
    await this.writer.write(enc.encode(cmd + "\n"));
    const reply = await wait;
    if (reply.startsWith("ERR ")) throw new Error(reply);
    return reply.slice(3);
  }

  async uploadGif(bin: Uint8Array, onProgress: (pct: number) => void = () => {}): Promise<string> {
    const crcHex = ieeeCrc32(bin).toString(16).toUpperCase().padStart(8, "0");
    onProgress(1);
    await this.sendCmd(`GIF_BEGIN ${bin.length} ${crcHex}`, 15000);
    const CHUNK = 720;
    for (let off = 0; off < bin.length; off += CHUNK) {
      const slice = bin.subarray(off, Math.min(off + CHUNK, bin.length));
      await this.sendCmd("GIF_DATA " + bytesToBase64(slice), 5000);
      onProgress(Math.round(((off + slice.length) / bin.length) * 95));
    }
    await this.sendCmd("GIF_END", 10000);
    onProgress(100);
    return crcHex;
  }

  async close(): Promise<void> {
    this.readLoopActive = false;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    try {
      if (this.reader) await this.reader.cancel();
    } catch {}
    try {
      if (this.reader) this.reader.releaseLock();
    } catch {}
    try {
      if (this.writer) this.writer.releaseLock();
    } catch {}
    try {
      await this.port.close();
    } catch {}
    this.reader = null;
    this.writer = null;
  }
}

export interface SerialActionResult {
  readonly connected: boolean;
  readonly role: "" | "host" | "dongle";
  readonly bios: boolean;
  readonly infoReadout?: string;
  readonly peerMac?: string;
  readonly autoEco?: number;
  readonly aesKey?: string;
  readonly autoPairLabel?: string;
  readonly dualGifLabel?: string;
  readonly progressPct?: number;
  readonly log?: string;
}

export interface WirelessSerialShape {
  readonly portChangeStream: Stream.Stream<string>;
  readonly getAuthorizedSummary: () => Effect.Effect<string>;
  readonly connect: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly disconnect: () => Effect.Effect<SerialActionResult>;
  readonly fetchInfo: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly sendAction: (cmd: string, timeoutMs?: number) => Effect.Effect<string, SerialError>;
  readonly setPeerMac: (mac: string) => Effect.Effect<SerialActionResult, SerialError>;
  readonly setAutoEco: (sec: number) => Effect.Effect<SerialActionResult, SerialError>;
  readonly setAesKey: (key: string) => Effect.Effect<SerialActionResult, SerialError>;
  readonly disableEnc: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly clearBonds: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly clearGif: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly toggleBios: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly bootloader: () => Effect.Effect<SerialActionResult, SerialError>;
  readonly reboot: () => Effect.Effect<SerialActionResult>;
  readonly uploadSingleGif: (
    target: "host" | "dongle",
    bin: Uint8Array,
    onProgress: (pct: number) => void
  ) => Effect.Effect<SerialActionResult, SerialError>;
  readonly autoPairStep: (aesKeyInput: string) => Effect.Effect<SerialActionResult, SerialError>;
  readonly uploadDualGifStep: (
    hostBin: Uint8Array,
    dglBin: Uint8Array,
    onProgress: (pct: number) => void
  ) => Effect.Effect<SerialActionResult, SerialError>;
}

export class WirelessSerialService extends Context.Service<WirelessSerialService, WirelessSerialShape>()(
  "studio/WirelessSerialService"
) {}

export const WirelessSerialLive = Layer.effect(
  WirelessSerialService,
  Effect.gen(function* () {
    let session: SerialSession | null = null;
    let currentInfo: BoardInfo | null = null;
    const pendingPair: PendingBoards = { host: null, dongle: null };
    const pendingDualGif: PendingBoards = { host: null, dongle: null };

    async function getSummaryAsync(): Promise<string> {
      if (session || typeof navigator === "undefined" || !navigator.serial?.getPorts) {
        return "Connect Host (CH340K UART) or Dongle (Moonlander CDC) at 115200 baud — no recompile needed.";
      }
      try {
        const ports = await navigator.serial.getPorts();
        let hasHost = false;
        let hasDongle = false;
        for (const p of ports) {
          const kind = classifyPortByVid(p);
          if (kind === "host") hasHost = true;
          if (kind === "dongle") hasDongle = true;
        }
        if (hasHost && hasDongle) {
          return "Authorized: HOST (CH340K) + DONGLE (Moonlander CDC) — ready for 1-click Auto-Pair / Dual GIF.";
        }
        if (hasHost) {
          return "Authorized: HOST (CH340K). Click AUTO-PAIR or CONNECT SERIAL to authorize DONGLE (Moonlander CDC).";
        }
        if (hasDongle) {
          return "Authorized: DONGLE (Moonlander CDC). Click AUTO-PAIR or CONNECT SERIAL to authorize HOST (CH340K).";
        }
        return "No serial boards authorized yet — click CONNECT SERIAL or AUTO-PAIR & ENCRYPT (Chrome / Edge).";
      } catch {
        return "No serial boards authorized yet — click CONNECT SERIAL or AUTO-PAIR & ENCRYPT (Chrome / Edge).";
      }
    }

    async function closeSession(): Promise<void> {
      if (session) {
        await session.close();
        session = null;
      }
      currentInfo = null;
    }

    async function fetchInfoAsync(): Promise<BoardInfo> {
      if (!session) throw new SerialError({ message: "Not connected" });
      const info = await session.queryInfo();
      currentInfo = info;
      return info;
    }

    function infoToResult(info: BoardInfo, log?: string): SerialActionResult {
      return {
        connected: true,
        role: info.role,
        bios: Boolean(info.bios),
        infoReadout: formatBoardInfo(info),
        peerMac: info.peer || undefined,
        autoEco: typeof info.auto_eco === "number" ? info.auto_eco : undefined,
        log: log ?? `INFO: ${JSON.stringify(info)}`,
      };
    }

    async function probePortRole(port: SerialPort): Promise<{ port: SerialPort; info: BoardInfo } | null> {
      const s = new SerialSession(port);
      try {
        await s.open(115200);
        const info = await s.queryInfo();
        if (info && (info.role === "host" || info.role === "dongle")) {
          return { port, info };
        }
        return null;
      } catch {
        return null;
      } finally {
        await s.close();
      }
    }

    async function resolveBothBoards(
      state: PendingBoards,
      defaultLabel: string,
      step2Prefix: string
    ): Promise<{ boards?: { host: SerialPort; dongle: SerialPort }; nextLabel: string; message?: string }> {
      const boards: PendingBoards = { host: state.host || null, dongle: state.dongle || null };
      if (typeof navigator !== "undefined" && navigator.serial?.getPorts) {
        const granted = await navigator.serial.getPorts();
        for (const p of granted) {
          const kind = classifyPortByVid(p);
          if (kind && !boards[kind]) boards[kind] = p;
        }
      }

      if (!boards.host || !boards.dongle) {
        if (typeof navigator === "undefined" || !navigator.serial) {
          throw new SerialError({ message: "Web Serial not supported in this browser." });
        }
        const pickedPort = await navigator.serial.requestPort();
        const probed = await probePortRole(pickedPort);
        if (!probed) {
          throw new SerialError({ message: "Selected port did not answer INFO with role 'host' or 'dongle'." });
        }
        boards[probed.info.role] = probed.port;
        if (!boards.host || !boards.dongle) {
          state.host = boards.host;
          state.dongle = boards.dongle;
          const missing = boards.host ? "DONGLE" : "HOST";
          return {
            nextLabel: `${step2Prefix} ${missing} (2/2)`,
            message: `Found ${probed.info.role.toUpperCase()} (${probed.info.mac}). Click the button once more to select the ${missing} board — Chrome allows one port picker per click.`,
          };
        }
      }

      state.host = null;
      state.dongle = null;
      return { boards: { host: boards.host, dongle: boards.dongle }, nextLabel: defaultLabel };
    }

    const portChangeStream: Stream.Stream<string> = Stream.callback<string>((queue) =>
      Effect.gen(function* () {
        const initial = yield* Effect.promise(() => getSummaryAsync());
        Queue.offerUnsafe(queue, initial);
        if (typeof navigator !== "undefined" && navigator.serial?.addEventListener) {
          const onChange = () => {
            void getSummaryAsync().then((txt) => Queue.offerUnsafe(queue, txt));
          };
          navigator.serial.addEventListener("connect", onChange);
          navigator.serial.addEventListener("disconnect", onChange);
        }
      })
    );

    yield* Effect.addFinalizer(() => Effect.promise(() => closeSession()));

    return {
      portChangeStream,
      getAuthorizedSummary: () => Effect.promise(() => getSummaryAsync()),

      connect: () =>
        Effect.tryPromise({
          try: async () => {
            if (typeof navigator === "undefined" || !navigator.serial) {
              throw new SerialError({ message: "Web Serial is not supported in this browser (use Chrome/Edge)." });
            }
            const port = await navigator.serial.requestPort();
            session = new SerialSession(port);
            await session.open(115200);
            const info = await fetchInfoAsync();
            return infoToResult(info, `Connected at 115200 baud. INFO: ${JSON.stringify(info)}`);
          },
          catch: toSerialError("Web Serial connection failed"),
        }),

      disconnect: () =>
        Effect.promise(async () => {
          await closeSession();
          const summary = await getSummaryAsync();
          return { connected: false, role: "", bios: false, infoReadout: summary, log: "Disconnected." };
        }),

      fetchInfo: () =>
        Effect.tryPromise({
          try: async () => infoToResult(await fetchInfoAsync()),
          catch: toSerialError("INFO failed"),
        }),

      sendAction: (cmd, timeoutMs = 4000) =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            return session.sendCmd(cmd, timeoutMs);
          },
          catch: toSerialError(`Command failed: ${cmd}`),
        }),

      setPeerMac: (mac) =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const r = await session.sendCmd(`SET_PEER ${mac.trim().toUpperCase()}`);
            const info = await fetchInfoAsync().catch(() => currentInfo);
            return info
              ? infoToResult(info, `SET_PEER OK -> ${r}`)
              : { connected: true, role: (currentInfo?.role ?? "") as "" | "host" | "dongle", bios: Boolean(currentInfo?.bios), log: `SET_PEER OK -> ${r}` };
          },
          catch: toSerialError("SET_PEER failed"),
        }),

      setAutoEco: (sec) =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const r = await session.sendCmd(`SET_AUTO_ECO ${Math.max(0, Math.round(sec) || 0)}`);
            return {
              connected: true,
              role: (currentInfo?.role ?? "") as "" | "host" | "dongle",
              bios: Boolean(currentInfo?.bios),
              log: `SET_AUTO_ECO OK -> ${r}`,
            };
          },
          catch: toSerialError("SET_AUTO_ECO failed"),
        }),

      setAesKey: (key) =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const keyHex = key.trim().toUpperCase() || generateAesKeyHex();
            const r = await session.sendCmd(`SET_KEY ${keyHex}`);
            const info = await fetchInfoAsync().catch(() => currentInfo);
            const msg = `SET_KEY OK -> ${r} (save this exact key on both boards!)`;
            return info
              ? { ...infoToResult(info, msg), aesKey: keyHex }
              : { connected: true, role: (currentInfo?.role ?? "") as "" | "host" | "dongle", bios: Boolean(currentInfo?.bios), aesKey: keyHex, log: msg };
          },
          catch: toSerialError("SET_KEY failed"),
        }),

      disableEnc: () =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const r = await session.sendCmd("SET_KEY OFF");
            const info = await fetchInfoAsync().catch(() => currentInfo);
            return info
              ? infoToResult(info, `SET_KEY OK -> ${r}`)
              : { connected: true, role: (currentInfo?.role ?? "") as "" | "host" | "dongle", bios: Boolean(currentInfo?.bios), log: `SET_KEY OK -> ${r}` };
          },
          catch: toSerialError("SET_KEY OFF failed"),
        }),

      clearBonds: () =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const r = await session.sendCmd("CLEAR_BONDS");
            return { connected: true, role: (currentInfo?.role ?? "") as "" | "host" | "dongle", bios: Boolean(currentInfo?.bios), log: `CLEAR_BONDS OK -> ${r}` };
          },
          catch: toSerialError("CLEAR_BONDS failed"),
        }),

      clearGif: () =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const r = await session.sendCmd("GIF_CLEAR", 10000);
            const info = await fetchInfoAsync().catch(() => currentInfo);
            const msg = `GIF_CLEAR OK -> ${r} (reverted to built-in animation)`;
            return info
              ? infoToResult(info, msg)
              : { connected: true, role: (currentInfo?.role ?? "") as "" | "host" | "dongle", bios: Boolean(currentInfo?.bios), log: msg };
          },
          catch: toSerialError("GIF_CLEAR failed"),
        }),

      toggleBios: () =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const next = currentInfo?.bios ? 0 : 1;
            await session.sendCmd(`SET_BIOS_MODE ${next}`, 2000).catch(() => {});
            await closeSession();
            return {
              connected: false,
              role: "" as const,
              bios: false,
              infoReadout: await getSummaryAsync(),
              log: `Dongle switching to ${next ? "BIOS BOOT (pure boot keyboard, no CDC)" : "NORMAL"} mode and rebooting...`,
            };
          },
          catch: toSerialError("SET_BIOS_MODE failed"),
        }),

      bootloader: () =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            await session.sendCmd("BOOTLOADER", 2000).catch(() => {});
            await closeSession();
            return {
              connected: false,
              role: "" as const,
              bios: false,
              infoReadout: await getSummaryAsync(),
              log: "Dongle rebooting into ROM Download Bootloader (ready to flash without BOOT button)!",
            };
          },
          catch: toSerialError("BOOTLOADER failed"),
        }),

      reboot: () =>
        Effect.promise(async () => {
          if (session) {
            await session.sendCmd("REBOOT", 2000).catch(() => {});
          }
          await closeSession();
          return {
            connected: false,
            role: "" as const,
            bios: false,
            infoReadout: await getSummaryAsync(),
            log: "Device rebooting...",
          };
        }),

      uploadSingleGif: (target, bin, onProgress) =>
        Effect.tryPromise({
          try: async () => {
            if (!session) throw new SerialError({ message: "Not connected" });
            const crcHex = await session.uploadGif(bin, onProgress);
            const info = await fetchInfoAsync().catch(() => currentInfo);
            const msg = `ZGIF UPLOAD COMPLETE (${target.toUpperCase()}, CRC=${crcHex}).`;
            return info
              ? { ...infoToResult(info, msg), progressPct: 100 }
              : { connected: true, role: (currentInfo?.role ?? "") as "" | "host" | "dongle", bios: Boolean(currentInfo?.bios), progressPct: 100, log: msg };
          },
          catch: toSerialError("GIF upload failed"),
        }),

      autoPairStep: (aesKeyInput) =>
        Effect.tryPromise({
          try: async () => {
            if (session) await closeSession();
            const resolved = await resolveBothBoards(pendingPair, "AUTO-PAIR & ENCRYPT", "PICK");
            if (!resolved.boards) {
              return {
                connected: false,
                role: "" as const,
                bios: false,
                autoPairLabel: resolved.nextLabel,
                log: resolved.message,
              };
            }
            const hostS = new SerialSession(resolved.boards.host);
            const dglS = new SerialSession(resolved.boards.dongle);
            try {
              await hostS.open(115200);
              await dglS.open(115200);
              const [hostInfo, dglInfo] = await Promise.all([hostS.queryInfo(), dglS.queryInfo()]);
              if (hostInfo.role !== "host" || dglInfo.role !== "dongle") {
                throw new SerialError({ message: `Expected host & dongle roles, got '${hostInfo.role}' and '${dglInfo.role}'.` });
              }
              const keyHex = aesKeyInput.trim().toUpperCase() || generateAesKeyHex();
              await hostS.sendCmd(`SET_PEER ${dglInfo.mac}`);
              await dglS.sendCmd(`SET_PEER ${hostInfo.mac}`);
              await hostS.sendCmd(`SET_KEY ${keyHex}`);
              await dglS.sendCmd(`SET_KEY ${keyHex}`);
              return {
                connected: false,
                role: "" as const,
                bios: false,
                aesKey: keyHex,
                autoPairLabel: "AUTO-PAIR & ENCRYPT",
                infoReadout: await getSummaryAsync(),
                log: `AUTO-PAIR OK! Host (${hostInfo.mac}) <-> Dongle (${dglInfo.mac}) encrypted with AES-128.`,
              };
            } finally {
              await hostS.close();
              await dglS.close();
            }
          },
          catch: (cause) => {
            pendingPair.host = null;
            pendingPair.dongle = null;
            return toSerialError("Auto-pair failed")(cause);
          },
        }),

      uploadDualGifStep: (hostBin, dglBin, onProgress) =>
        Effect.tryPromise({
          try: async () => {
            if (session) await closeSession();
            const resolved = await resolveBothBoards(pendingDualGif, "UPLOAD GIF TO BOTH", "GIF PICK");
            if (!resolved.boards) {
              return {
                connected: false,
                role: "" as const,
                bios: false,
                dualGifLabel: resolved.nextLabel,
                log: resolved.message,
              };
            }
            const hostS = new SerialSession(resolved.boards.host);
            const dglS = new SerialSession(resolved.boards.dongle);
            try {
              await hostS.open(115200);
              await dglS.open(115200);
              await Promise.all([hostS.queryInfo(), dglS.queryInfo()]);
              await hostS.uploadGif(hostBin, (p) => onProgress(Math.round(p * 0.5)));
              await dglS.uploadGif(dglBin, (p) => onProgress(50 + Math.round(p * 0.5)));
              onProgress(100);
              return {
                connected: false,
                role: "" as const,
                bios: false,
                dualGifLabel: "UPLOAD GIF TO BOTH",
                progressPct: 100,
                infoReadout: await getSummaryAsync(),
                log: "DUAL GIF UPLOAD COMPLETE! Both LCDs reloaded live.",
              };
            } finally {
              await hostS.close();
              await dglS.close();
            }
          },
          catch: (cause) => {
            pendingDualGif.host = null;
            pendingDualGif.dongle = null;
            return toSerialError("Dual GIF upload failed")(cause);
          },
        }),
    };
  })
);

// --- effect/ui Component: WirelessSerialPanel ---
const SerialResultSchema = Schema.Struct({
  connected: Schema.Boolean,
  role: Schema.Literals(["", "host", "dongle"]),
  bios: Schema.Boolean,
  infoReadout: Schema.optional(Schema.String),
  peerMac: Schema.optional(Schema.String),
  autoEco: Schema.optional(Schema.Number),
  aesKey: Schema.optional(Schema.String),
  autoPairLabel: Schema.optional(Schema.String),
  dualGifLabel: Schema.optional(Schema.String),
  progressPct: Schema.optional(Schema.Number),
  log: Schema.optional(Schema.String),
});

const SerialModel = Schema.Struct({
  connected: Schema.Boolean,
  role: Schema.Literals(["", "host", "dongle"]),
  bios: Schema.Boolean,
  infoReadout: Schema.String,
  peerMac: Schema.String,
  autoEco: Schema.Number,
  aesKey: Schema.String,
  autoPairLabel: Schema.String,
  dualGifLabel: Schema.String,
  progressPct: Schema.Number,
  logs: Schema.String,
});

const SerialMessage = UiSchema.TaggedEnum({
  PortsUpdated: { summary: Schema.String },
  PeerMacChanged: { value: Schema.String },
  AutoEcoChanged: { value: Schema.String },
  AesKeyChanged: { value: Schema.String },
  ProgressUpdated: { pct: Schema.Number },
  ActionCompleted: { result: SerialResultSchema },
  ActionFailed: { prefix: Schema.String, message: Schema.String, resetAutoPair: Schema.Boolean, resetDualGif: Schema.Boolean },
  ClickedConnect: {},
  ClickedDisconnect: {},
  ClickedInfo: {},
  ClickedAutoPair: {},
  ClickedUploadBoth: {},
  ClickedSetPeer: {},
  ClickedSetAutoEco: {},
  ClickedSetKey: {},
  ClickedDisableEnc: {},
  ClickedClearBonds: {},
  ClickedUploadGif: { target: Schema.Literals(["host", "dongle"]) },
  ClickedClearGif: {},
  ClickedToggleBios: {},
  ClickedBootloader: {},
  ClickedReboot: {},
});

function appendLog(prev: string, msg: string): string {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  return prev ? `${prev}\n${line}` : line;
}

class SerialConnectCmd extends Command.Service<SerialConnectCmd>()("studio/SerialConnect", {
  args: {},
  success: SerialMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      return () =>
        serial.connect().pipe(
          Effect.match({
            onSuccess: (result) => SerialMessage.ActionCompleted({ result }),
            onFailure: (err) =>
              SerialMessage.ActionFailed({
                prefix: "ERROR",
                message: err.message,
                resetAutoPair: false,
                resetDualGif: false,
              }),
          })
        );
    })
  );
}

class SerialDisconnectCmd extends Command.Service<SerialDisconnectCmd>()("studio/SerialDisconnect", {
  args: {},
  success: SerialMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      return () => serial.disconnect().pipe(Effect.map((result) => SerialMessage.ActionCompleted({ result })));
    })
  );
}

class SerialInfoCmd extends Command.Service<SerialInfoCmd>()("studio/SerialInfo", {
  args: {},
  success: SerialMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      return () =>
        serial.fetchInfo().pipe(
          Effect.match({
            onSuccess: (result) => SerialMessage.ActionCompleted({ result }),
            onFailure: (err) =>
              SerialMessage.ActionFailed({
                prefix: "ERROR",
                message: err.message,
                resetAutoPair: false,
                resetDualGif: false,
              }),
          })
        );
    })
  );
}

class SerialAutoPairCmd extends Command.Service<SerialAutoPairCmd>()("studio/SerialAutoPair", {
  args: { aesKey: Schema.String },
  success: SerialMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      return ({ aesKey }) =>
        serial.autoPairStep(aesKey).pipe(
          Effect.match({
            onSuccess: (result) => SerialMessage.ActionCompleted({ result }),
            onFailure: (err) =>
              SerialMessage.ActionFailed({
                prefix: "AUTO-PAIR ERROR",
                message: err.message,
                resetAutoPair: true,
                resetDualGif: false,
              }),
          })
        );
    })
  );
}

class SerialUploadBothCmd extends Command.Service<SerialUploadBothCmd>()("studio/SerialUploadBoth", {
  args: {},
  success: SerialMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      const gif = yield* GifBinaryProvider;
      return () =>
        Stream.callback<typeof SerialMessage.Type>((queue) =>
          Effect.gen(function* () {
            const hostBin = gif.buildZgifBinary("host");
            const dglBin = gif.buildZgifBinary("dongle");
            if (!hostBin || !dglBin) {
              Queue.offerUnsafe(
                queue,
                SerialMessage.ActionFailed({
                  prefix: "ERROR",
                  message: "Load a GIF or image in section 01 first!",
                  resetAutoPair: false,
                  resetDualGif: false,
                })
              );
              Queue.endUnsafe(queue);
              return;
            }
            yield* Effect.forkScoped(
              serial
                .uploadDualGifStep(hostBin, dglBin, (pct) => {
                  Queue.offerUnsafe(queue, SerialMessage.ProgressUpdated({ pct }));
                })
                .pipe(
                  Effect.match({
                    onSuccess: (result) => {
                      Queue.offerUnsafe(queue, SerialMessage.ActionCompleted({ result }));
                      Queue.endUnsafe(queue);
                    },
                    onFailure: (err) => {
                      Queue.offerUnsafe(
                        queue,
                        SerialMessage.ActionFailed({
                          prefix: "DUAL GIF ERROR",
                          message: err.message,
                          resetAutoPair: false,
                          resetDualGif: true,
                        })
                      );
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

class SerialSimpleCmd extends Command.Service<SerialSimpleCmd>()("studio/SerialSimpleCmd", {
  args: {
    action: Schema.Literals([
      "setPeer",
      "setAutoEco",
      "setKey",
      "disableEnc",
      "clearBonds",
      "clearGif",
      "toggleBios",
      "bootloader",
      "reboot",
    ]),
    value: Schema.String,
  },
  success: SerialMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      return ({ action, value }) => {
        const eff = (() => {
          switch (action) {
            case "setPeer":
              return serial.setPeerMac(value);
            case "setAutoEco":
              return serial.setAutoEco(parseInt(value, 10) || 0);
            case "setKey":
              return serial.setAesKey(value);
            case "disableEnc":
              return serial.disableEnc();
            case "clearBonds":
              return serial.clearBonds();
            case "clearGif":
              return serial.clearGif();
            case "toggleBios":
              return serial.toggleBios();
            case "bootloader":
              return serial.bootloader();
            case "reboot":
              return serial.reboot();
          }
        })();
        return eff.pipe(
          Effect.match({
            onSuccess: (result) => SerialMessage.ActionCompleted({ result }),
            onFailure: (err) =>
              SerialMessage.ActionFailed({
                prefix: "ERROR",
                message: err.message,
                resetAutoPair: false,
                resetDualGif: false,
              }),
          })
        );
      };
    })
  );
}

class SerialUploadSingleGifCmd extends Command.Service<SerialUploadSingleGifCmd>()("studio/SerialUploadSingleGif", {
  args: { target: Schema.Literals(["host", "dongle"]) },
  success: SerialMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const serial = yield* WirelessSerialService;
      const gif = yield* GifBinaryProvider;
      return ({ target }) =>
        Stream.callback<typeof SerialMessage.Type>((queue) =>
          Effect.gen(function* () {
            const bin = gif.buildZgifBinary(target);
            if (!bin || !bin.length) {
              Queue.offerUnsafe(
                queue,
                SerialMessage.ActionFailed({
                  prefix: "ERROR",
                  message: "Load a GIF or image first in section 01 above!",
                  resetAutoPair: false,
                  resetDualGif: false,
                })
              );
              Queue.endUnsafe(queue);
              return;
            }
            yield* Effect.forkScoped(
              serial
                .uploadSingleGif(target, bin, (pct) => {
                  Queue.offerUnsafe(queue, SerialMessage.ProgressUpdated({ pct }));
                })
                .pipe(
                  Effect.match({
                    onSuccess: (result) => {
                      Queue.offerUnsafe(queue, SerialMessage.ActionCompleted({ result }));
                      Queue.endUnsafe(queue);
                    },
                    onFailure: (err) => {
                      Queue.offerUnsafe(
                        queue,
                        SerialMessage.ActionFailed({
                          prefix: "ERROR",
                          message: err.message,
                          resetAutoPair: false,
                          resetDualGif: false,
                        })
                      );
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

class SerialPortsSub extends Context.Service<SerialPortsSub, { readonly stream: Stream.Stream<string> }>()(
  "studio/SerialPortsSub"
) {}

const SerialPortsSubLive = Layer.effect(
  SerialPortsSub,
  Effect.gen(function* () {
    const serial = yield* WirelessSerialService;
    return { stream: serial.portChangeStream };
  })
);

export const WirelessSerialPanel = Html.component({
  name: "WirelessSerialPanel",
  model: SerialModel,
  message: SerialMessage,
}).make({
  init: () => ({
    connected: false,
    role: "" as const,
    bios: false,
    infoReadout: "Connect Host (CH340K UART) or Dongle (Moonlander CDC) at 115200 baud — no recompile needed.",
    peerMac: "",
    autoEco: 300,
    aesKey: "",
    autoPairLabel: "AUTO-PAIR & ENCRYPT",
    dualGifLabel: "UPLOAD GIF TO BOTH",
    progressPct: 0,
    logs: "Web Serial ready (Chrome / Edge).",
  }),

  subscriptions: () => [
    Subscription.make("serial-ports", [], () =>
      Stream.unwrap(
        Effect.map(SerialPortsSub, (s) =>
          s.stream.pipe(Stream.map((summary) => SerialMessage.PortsUpdated({ summary })))
        )
      )
    ),
  ],

  update: ($, message) =>
    SerialMessage.match(message, {
      PortsUpdated: ({ summary }) => ($.model.connected ? $.model : { ...$.model, infoReadout: summary }),
      PeerMacChanged: ({ value }) => ({ ...$.model, peerMac: value }),
      AutoEcoChanged: ({ value }) => ({ ...$.model, autoEco: parseInt(value, 10) || 0 }),
      AesKeyChanged: ({ value }) => ({ ...$.model, aesKey: value }),
      ProgressUpdated: ({ pct }) => ({ ...$.model, progressPct: pct }),
      ActionCompleted: ({ result }) => ({
        ...$.model,
        connected: result.connected,
        role: result.role,
        bios: result.bios,
        infoReadout: result.infoReadout ?? $.model.infoReadout,
        peerMac: result.peerMac ?? $.model.peerMac,
        autoEco: result.autoEco ?? $.model.autoEco,
        aesKey: result.aesKey ?? $.model.aesKey,
        autoPairLabel: result.autoPairLabel ?? $.model.autoPairLabel,
        dualGifLabel: result.dualGifLabel ?? $.model.dualGifLabel,
        progressPct: result.progressPct ?? $.model.progressPct,
        logs: result.log ? appendLog($.model.logs, result.log) : $.model.logs,
      }),
      ActionFailed: ({ prefix, message: msg, resetAutoPair, resetDualGif }) => ({
        ...$.model,
        progressPct: resetDualGif ? 0 : $.model.progressPct,
        autoPairLabel: resetAutoPair ? "AUTO-PAIR & ENCRYPT" : $.model.autoPairLabel,
        dualGifLabel: resetDualGif ? "UPLOAD GIF TO BOTH" : $.model.dualGifLabel,
        logs: appendLog($.model.logs, `${prefix}: ${msg}`),
      }),
      ClickedConnect: () => $.run(SerialConnectCmd.make({})),
      ClickedDisconnect: () => $.run(SerialDisconnectCmd.make({})),
      ClickedInfo: () => $.run(SerialInfoCmd.make({})),
      ClickedAutoPair: () => $.run(SerialAutoPairCmd.make({ aesKey: $.model.aesKey })),
      ClickedUploadBoth: () => $.run(SerialUploadBothCmd.make({})),
      ClickedSetPeer: () => $.run(SerialSimpleCmd.make({ action: "setPeer", value: $.model.peerMac })),
      ClickedSetAutoEco: () => $.run(SerialSimpleCmd.make({ action: "setAutoEco", value: String($.model.autoEco) })),
      ClickedSetKey: () => $.run(SerialSimpleCmd.make({ action: "setKey", value: $.model.aesKey })),
      ClickedDisableEnc: () => $.run(SerialSimpleCmd.make({ action: "disableEnc", value: "" })),
      ClickedClearBonds: () => $.run(SerialSimpleCmd.make({ action: "clearBonds", value: "" })),
      ClickedUploadGif: ({ target }) => $.run(SerialUploadSingleGifCmd.make({ target })),
      ClickedClearGif: () => $.run(SerialSimpleCmd.make({ action: "clearGif", value: "" })),
      ClickedToggleBios: () => $.run(SerialSimpleCmd.make({ action: "toggleBios", value: "" })),
      ClickedBootloader: () => $.run(SerialSimpleCmd.make({ action: "bootloader", value: "" })),
      ClickedReboot: () => $.run(SerialSimpleCmd.make({ action: "reboot", value: "" })),
    }),

  view: (h, model) => {
    const connected = model.connected;
    const isHost = connected && model.role === "host";
    const isDongle = connected && model.role === "dongle";

    return h.div.class("card").style({ height: "100%" }).children(
      h.h2.children(
        h.span.children("03 // WEB SERIAL CONTROL"),
        h.div.class("btn-row").children(
          h.span
            .attr("id", "serialStatusBadge")
            .class("badge", connected ? "ok" : "warn")
            .children(connected ? `SERIAL: ${model.role ? model.role.toUpperCase() : "CONNECTED"}` : "SERIAL: OFF"),
          h.button.attr("id", "btnSerialAutoPair").class("green sm").attr("type", "button").on("click", SerialMessage.ClickedAutoPair()).children(model.autoPairLabel),
          h.button.attr("id", "btnSerialUploadBothGifs").class("green sm").attr("type", "button").on("click", SerialMessage.ClickedUploadBoth()).children(model.dualGifLabel),
          h.button.attr("id", "btnSerialConnect").class("primary sm").attr("type", "button").disabled(connected).on("click", SerialMessage.ClickedConnect()).children("CONNECT SERIAL"),
          h.button.attr("id", "btnSerialDisconnect").class("sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedDisconnect()).children("DISCONNECT")
        )
      ),
      h.div.attr("id", "serialInfoReadout").class("muted").style({ fontFamily: "var(--mono)" }).children(model.infoReadout),
      h.div.class("controls-grid").children(
        h.label.class("ctrl").children(
          h.span.children("Paired Peer MAC"),
          h.div.class("crop-pair").children(
            h.input
              .attr("id", "txtSerialPeerMac")
              .attr("type", "text")
              .attr("placeholder", "30:ED:A0:05:73:38")
              .attr("maxlength", "17")
              .value(model.peerMac)
              .on("input", ({ value }) => SerialMessage.PeerMacChanged({ value }))
              .style({ flex: "1", minWidth: "0" }),
            h.button.attr("id", "btnSerialSetPeer").class("sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedSetPeer()).children("SAVE MAC")
          )
        ),
        h.label.class("ctrl").children(
          h.span.children("Auto-Eco Timeout (sec, 0=off)"),
          h.div.class("crop-pair").children(
            h.input
              .attr("id", "numSerialAutoEco")
              .attr("type", "number")
              .attr("min", "0")
              .attr("max", "3600")
              .attr("step", "30")
              .value(String(model.autoEco))
              .on("input", ({ value }) => SerialMessage.AutoEcoChanged({ value })),
            h.button.attr("id", "btnSerialSetAutoEco").class("sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedSetAutoEco()).children("SAVE TIMER")
          )
        ),
        h.label.class("ctrl").style({ gridColumn: "1 / -1" }).children(
          h.span.children("ESP-NOW AES-128 Key (32 hex chars, blank = auto-generate)"),
          h.div.class("crop-pair").children(
            h.input
              .attr("id", "txtSerialAesKey")
              .attr("type", "text")
              .attr("placeholder", "32 hex chars (leave empty to generate)")
              .attr("maxlength", "32")
              .value(model.aesKey)
              .on("input", ({ value }) => SerialMessage.AesKeyChanged({ value }))
              .style({ flex: "1", minWidth: "0" }),
            h.button.attr("id", "btnSerialSetKey").class("sm amber").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedSetKey()).children("SAVE KEY"),
            h.button.attr("id", "btnSerialDisableEnc").class("sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedDisableEnc()).children("DISABLE ENC")
          )
        )
      ),
      h.div.class("btn-row").children(
        h.button.attr("id", "btnSerialInfo").class("sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedInfo()).children("REFRESH INFO"),
        h.button.attr("id", "btnSerialUploadHostGif").class("green sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedUploadGif({ target: "host" })).children("UPLOAD GIF (HOST)"),
        h.button.attr("id", "btnSerialUploadDongleGif").class("green sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedUploadGif({ target: "dongle" })).children("UPLOAD GIF (DONGLE)"),
        h.button.attr("id", "btnSerialClearGif").class("sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedClearGif()).children("RESET BUILT-IN GIF"),
        h.button.attr("id", "btnSerialClearBonds").class("amber sm").attr("type", "button").disabled(!isHost).on("click", SerialMessage.ClickedClearBonds()).children("CLEAR BLE BONDS"),
        h.button.attr("id", "btnSerialToggleBios").class("amber sm").attr("type", "button").disabled(!isDongle).on("click", SerialMessage.ClickedToggleBios()).children("TOGGLE BIOS MODE"),
        h.button.attr("id", "btnSerialBootloader").class("amber sm").attr("type", "button").disabled(!isDongle).on("click", SerialMessage.ClickedBootloader()).children("DONGLE BOOTLOADER"),
        h.button.attr("id", "btnSerialReboot").class("danger sm").attr("type", "button").disabled(!connected).on("click", SerialMessage.ClickedReboot()).children("REBOOT")
      ),
      h.div
        .attr("id", "serialProgressWrap")
        .class("progress-wrap")
        .style({ display: model.progressPct > 0 ? "block" : "none" })
        .children(
          h.div
            .attr("id", "serialProgressBar")
            .class("progress-bar")
            .style({ width: `${Math.max(0, Math.min(100, model.progressPct))}%` })
        ),
      h.pre.attr("id", "serialLog").class("serial-log").children(model.logs)
    );
  },
});

export const WirelessSerialCommandsLive = Layer.mergeAll(
  SerialConnectCmd.layer,
  SerialDisconnectCmd.layer,
  SerialInfoCmd.layer,
  SerialAutoPairCmd.layer,
  SerialUploadBothCmd.layer,
  SerialSimpleCmd.layer,
  SerialUploadSingleGifCmd.layer,
  SerialPortsSubLive
);
