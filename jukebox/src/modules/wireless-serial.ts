// Web Serial 115200 client for Wireless Host (UART0) and Dongle (TinyUSB CDC)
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

interface BoardInfo {
  role: "host" | "dongle";
  mode: string;
  mac: string;
  peer: string;
  enc: boolean;
  auto_eco?: number;
  eco?: boolean;
  usb?: boolean;
  bat_pct?: number;
  bat_mv?: number;
  usb_mv?: number;
  bios?: boolean;
  custom_gif?: boolean;
  gif_max?: number;
  w?: number;
  h?: number;
}

interface PendingBoards {
  host: SerialPort | null;
  dongle: SerialPort | null;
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
    this._startReadLoop();
  }

  async queryInfo(retries = 6): Promise<BoardInfo> {
    let lastErr: unknown = new Error("No INFO reply");
    for (let i = 0; i < retries; i++) {
      try {
        const raw = await this.sendCmd("INFO", 900);
        return JSON.parse(raw) as BoardInfo;
      } catch (err) {
        lastErr = err;
        if (i < retries - 1) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private _startReadLoop(): void {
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
                if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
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
    if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    try { if (this.reader) await this.reader.cancel(); } catch {}
    try { if (this.reader) this.reader.releaseLock(); } catch {}
    try { if (this.writer) this.writer.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
    this.reader = null;
    this.writer = null;
  }
}

export interface WirelessSerialOptions {
  getZgifBinary?: (target: "host" | "dongle") => Uint8Array | null;
  onLog?: (msg: string) => void;
}

export function initWirelessSerial({ getZgifBinary, onLog = () => {} }: WirelessSerialOptions = {}) {
  const statusBadge = document.getElementById("serialStatusBadge") as HTMLElement | null;
  const infoReadout = document.getElementById("serialInfoReadout") as HTMLElement | null;
  const btnConnect = document.getElementById("btnSerialConnect") as HTMLButtonElement | null;
  const btnDisconnect = document.getElementById("btnSerialDisconnect") as HTMLButtonElement | null;
  const btnAutoPair = document.getElementById("btnSerialAutoPair") as HTMLButtonElement | null;
  const btnUploadBothGifs = document.getElementById("btnSerialUploadBothGifs") as HTMLButtonElement | null;
  const btnInfo = document.getElementById("btnSerialInfo") as HTMLButtonElement | null;
  const txtPeerMac = document.getElementById("txtSerialPeerMac") as HTMLInputElement | null;
  const btnSetPeer = document.getElementById("btnSerialSetPeer") as HTMLButtonElement | null;
  const numAutoEco = document.getElementById("numSerialAutoEco") as HTMLInputElement | null;
  const btnSetAutoEco = document.getElementById("btnSerialSetAutoEco") as HTMLButtonElement | null;
  const txtAesKey = document.getElementById("txtSerialAesKey") as HTMLInputElement | null;
  const btnSetKey = document.getElementById("btnSerialSetKey") as HTMLButtonElement | null;
  const btnDisableEnc = document.getElementById("btnSerialDisableEnc") as HTMLButtonElement | null;
  const btnClearBonds = document.getElementById("btnSerialClearBonds") as HTMLButtonElement | null;
  const btnUploadHostGif = document.getElementById("btnSerialUploadHostGif") as HTMLButtonElement | null;
  const btnUploadDongleGif = document.getElementById("btnSerialUploadDongleGif") as HTMLButtonElement | null;
  const btnClearGif = document.getElementById("btnSerialClearGif") as HTMLButtonElement | null;
  const btnBootloader = document.getElementById("btnSerialBootloader") as HTMLButtonElement | null;
  const btnToggleBios = document.getElementById("btnSerialToggleBios") as HTMLButtonElement | null;
  const btnReboot = document.getElementById("btnSerialReboot") as HTMLButtonElement | null;
  const progWrap = document.getElementById("serialProgressWrap") as HTMLElement | null;
  const progBar = document.getElementById("serialProgressBar") as HTMLElement | null;
  const logEl = document.getElementById("serialLog") as HTMLElement | null;

  if (!btnConnect) return {};

  let session: SerialSession | null = null;
  let currentInfo: BoardInfo | null = null;

  function errMsg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  function log(msg: string): void {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    if (logEl) {
      logEl.textContent = (logEl.textContent ? logEl.textContent + "\n" : "") + line;
      logEl.scrollTop = logEl.scrollHeight;
    }
    onLog(msg);
  }

  function setProgress(pct: number): void {
    if (!progWrap || !progBar) return;
    progWrap.style.display = pct > 0 ? "block" : "none";
    progBar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  function setConnectedUi(connected: boolean): void {
    const role = currentInfo?.role || "";
    if (statusBadge) {
      statusBadge.textContent = connected ? `SERIAL: ${role ? role.toUpperCase() : "CONNECTED"}` : "SERIAL: OFF";
      statusBadge.className = "badge " + (connected ? "ok" : "warn");
    }
    if (btnConnect) btnConnect.disabled = connected;
    if (btnDisconnect) btnDisconnect.disabled = !connected;
    [
      btnInfo, btnSetPeer, btnSetAutoEco, btnSetKey, btnDisableEnc,
      btnUploadHostGif, btnUploadDongleGif, btnClearGif, btnReboot,
    ].forEach((b) => { if (b) b.disabled = !connected; });
    if (btnClearBonds) btnClearBonds.disabled = !(connected && role === "host");
    if (btnToggleBios) btnToggleBios.disabled = !(connected && role === "dongle");
    if (btnBootloader) btnBootloader.disabled = !(connected && role === "dongle");
  }

  function classifyPortByVid(port: SerialPort): "host" | "dongle" | null {
    const vid = port?.getInfo?.().usbVendorId;
    if (vid === 0x1a86) return "host";
    if (vid === 0x3297 || vid === 0x303a) return "dongle";
    return null;
  }

  async function refreshAuthorizedSummary(): Promise<void> {
    if (session || !infoReadout || !navigator.serial?.getPorts) return;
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
        infoReadout.textContent = "Authorized: HOST (CH340K) + DONGLE (Moonlander CDC) — ready for 1-click Auto-Pair / Dual GIF.";
      } else if (hasHost) {
        infoReadout.textContent = "Authorized: HOST (CH340K). Click AUTO-PAIR or CONNECT SERIAL to authorize DONGLE (Moonlander CDC).";
      } else if (hasDongle) {
        infoReadout.textContent = "Authorized: DONGLE (Moonlander CDC). Click AUTO-PAIR or CONNECT SERIAL to authorize HOST (CH340K).";
      } else {
        infoReadout.textContent = "No serial boards authorized yet — click CONNECT SERIAL or AUTO-PAIR & ENCRYPT (Chrome / Edge).";
      }
    } catch {}
  }

  async function disconnect(): Promise<void> {
    if (session) {
      await session.close();
      session = null;
    }
    currentInfo = null;
    setConnectedUi(false);
    log("Disconnected.");
    void refreshAuthorizedSummary();
  }

  async function fetchInfo(): Promise<BoardInfo> {
    if (!session) throw new Error("Not connected");
    const info = await session.queryInfo();
    const raw = JSON.stringify(info);
    currentInfo = info;
    setConnectedUi(true);
    if (txtPeerMac && info.peer) txtPeerMac.value = info.peer;
    if (numAutoEco && typeof info.auto_eco === "number") numAutoEco.value = String(info.auto_eco);
    if (infoReadout) {
      const parts = [
        info.role.toUpperCase(),
        `MAC ${info.mac}`,
        `PEER ${info.peer}`,
        info.enc ? "AES-128" : "OPEN",
      ];
      if (typeof info.usb === "boolean") {
        parts.push(info.usb
          ? `USB (${((info.usb_mv ?? 0) / 1000).toFixed(2)}V)`
          : `BAT ${info.bat_pct ?? 0}% (${((info.bat_mv ?? 0) / 1000).toFixed(2)}V)`);
      }
      if (typeof info.bios === "boolean") {
        parts.push(info.bios ? "BIOS BOOT" : "NORMAL USB");
      }
      parts.push(`${info.custom_gif ? "CUSTOM ZGIF" : "BUILT-IN"} (${info.w ?? 0}×${info.h ?? 0})`);
      infoReadout.textContent = parts.join(" | ");
    }
    log(`INFO: ${raw}`);
    return info;
  }

  async function uploadGif(target: "host" | "dongle"): Promise<void> {
    if (!session) throw new Error("Not connected");
    if (!getZgifBinary) throw new Error("GIF encoder not wired");
    const bin = getZgifBinary(target);
    if (!bin || !bin.length) throw new Error("Load a GIF or image first in section 01 above!");
    log(`Uploading ZGIF for ${target.toUpperCase()} (${Math.round(bin.length / 1024)} KB)...`);
    const crcHex = await session.uploadGif(bin, setProgress);
    log(`ZGIF UPLOAD COMPLETE (${target.toUpperCase()}, CRC=${crcHex}).`);
    await fetchInfo().catch(() => {});
  }

  btnConnect.addEventListener("click", async () => {
    if (!navigator.serial) {
      log("ERROR: Web Serial is not supported in this browser (use Chrome/Edge).");
      return;
    }
    try {
      const port = await navigator.serial.requestPort();
      session = new SerialSession(port);
      await session.open(115200);
      setConnectedUi(true);
      log("Connected at 115200 baud. Querying INFO...");
      await fetchInfo();
    } catch (err) {
      log("ERROR: " + errMsg(err));
      await disconnect();
    }
  });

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
    btn: HTMLButtonElement | null,
    defaultLabel: string,
    step2Prefix: string
  ): Promise<{ host: SerialPort; dongle: SerialPort } | null> {
    const boards: PendingBoards = { host: state.host || null, dongle: state.dongle || null };
    if (navigator.serial?.getPorts) {
      const granted = await navigator.serial.getPorts();
      for (const p of granted) {
        const kind = classifyPortByVid(p);
        if (kind && !boards[kind]) boards[kind] = p;
      }
    }

    if (!boards.host || !boards.dongle) {
      if (!navigator.serial) throw new Error("Web Serial not supported");
      const pickedPort = await navigator.serial.requestPort();
      const guessed = classifyPortByVid(pickedPort);
      log(guessed === "host"
        ? "Reading Host board (waiting for CH340K boot reset)..."
        : "Reading board INFO...");
      const probed = await probePortRole(pickedPort);
      if (!probed) {
        throw new Error("Selected port did not answer INFO with role 'host' or 'dongle'.");
      }
      boards[probed.info.role] = probed.port;
      if (!boards.host || !boards.dongle) {
        state.host = boards.host;
        state.dongle = boards.dongle;
        const missing = boards.host ? "DONGLE" : "HOST";
        if (btn) btn.textContent = `${step2Prefix} ${missing} (2/2)`;
        log(`Found ${probed.info.role.toUpperCase()} (${probed.info.mac}). Click the button once more to select the ${missing} board — Chrome allows one port picker per click.`);
        return null;
      }
    }

    state.host = null;
    state.dongle = null;
    if (btn) btn.textContent = defaultLabel;
    return { host: boards.host, dongle: boards.dongle };
  }

  const pendingPair: PendingBoards = { host: null, dongle: null };
  const pendingDualGif: PendingBoards = { host: null, dongle: null };

  if (btnAutoPair) {
    btnAutoPair.addEventListener("click", async () => {
      if (!navigator.serial) {
        log("ERROR: Web Serial is not supported in this browser.");
        return;
      }
      if (session) await disconnect();
      let hostS: SerialSession | null = null;
      let dglS: SerialSession | null = null;
      try {
        const boards = await resolveBothBoards(pendingPair, btnAutoPair, "AUTO-PAIR & ENCRYPT", "PICK");
        if (!boards) return;

        log("Opening Host & Dongle serial sessions...");
        hostS = new SerialSession(boards.host);
        dglS = new SerialSession(boards.dongle);
        await hostS.open(115200);
        await dglS.open(115200);
        const [hostInfo, dglInfo] = await Promise.all([hostS.queryInfo(), dglS.queryInfo()]);
        if (hostInfo.role !== "host" || dglInfo.role !== "dongle") {
          throw new Error(`Expected host & dongle roles, got '${hostInfo.role}' and '${dglInfo.role}'.`);
        }

        const keyHex = (txtAesKey?.value || "").trim().toUpperCase() || generateAesKeyHex();
        if (txtAesKey) txtAesKey.value = keyHex;

        await hostS.sendCmd(`SET_PEER ${dglInfo.mac}`);
        await dglS.sendCmd(`SET_PEER ${hostInfo.mac}`);
        await hostS.sendCmd(`SET_KEY ${keyHex}`);
        await dglS.sendCmd(`SET_KEY ${keyHex}`);
        log(`AUTO-PAIR OK! Host (${hostInfo.mac}) <-> Dongle (${dglInfo.mac}) encrypted with AES-128.`);
      } catch (err) {
        pendingPair.host = null;
        pendingPair.dongle = null;
        btnAutoPair.textContent = "AUTO-PAIR & ENCRYPT";
        log("AUTO-PAIR ERROR: " + errMsg(err));
      } finally {
        if (hostS) await hostS.close();
        if (dglS) await dglS.close();
        void refreshAuthorizedSummary();
      }
    });
  }

  if (btnUploadBothGifs) {
    btnUploadBothGifs.addEventListener("click", async () => {
      if (!navigator.serial) {
        log("ERROR: Web Serial is not supported in this browser.");
        return;
      }
      const hostBin = getZgifBinary?.("host");
      const dglBin = getZgifBinary?.("dongle");
      if (!hostBin || !dglBin) {
        log("ERROR: Load a GIF or image in section 01 first!");
        return;
      }
      if (session) await disconnect();
      let hostS: SerialSession | null = null;
      let dglS: SerialSession | null = null;
      try {
        const boards = await resolveBothBoards(pendingDualGif, btnUploadBothGifs, "UPLOAD GIF TO BOTH", "GIF PICK");
        if (!boards) return;

        log("Opening Host & Dongle serial sessions...");
        hostS = new SerialSession(boards.host);
        dglS = new SerialSession(boards.dongle);
        await hostS.open(115200);
        await dglS.open(115200);
        await Promise.all([hostS.queryInfo(), dglS.queryInfo()]);

        log(`Uploading Host ZGIF (${Math.round(hostBin.length / 1024)} KB)...`);
        await hostS.uploadGif(hostBin, (p) => setProgress(Math.round(p * 0.5)));
        log(`Uploading Dongle ZGIF (${Math.round(dglBin.length / 1024)} KB)...`);
        await dglS.uploadGif(dglBin, (p) => setProgress(50 + Math.round(p * 0.5)));
        setProgress(100);
        log("DUAL GIF UPLOAD COMPLETE! Both LCDs reloaded live.");
      } catch (err) {
        pendingDualGif.host = null;
        pendingDualGif.dongle = null;
        btnUploadBothGifs.textContent = "UPLOAD GIF TO BOTH";
        setProgress(0);
        log("DUAL GIF ERROR: " + errMsg(err));
      } finally {
        if (hostS) await hostS.close();
        if (dglS) await dglS.close();
        void refreshAuthorizedSummary();
      }
    });
  }

  btnDisconnect?.addEventListener("click", () => void disconnect());
  btnInfo?.addEventListener("click", () => void fetchInfo().catch((e) => log("ERROR: " + errMsg(e))));

  btnSetPeer?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const r = await session.sendCmd(`SET_PEER ${(txtPeerMac?.value || "").trim().toUpperCase()}`);
      log(`SET_PEER OK -> ${r}`);
      await fetchInfo().catch(() => {});
    } catch (e) { log("ERROR: " + errMsg(e)); }
  });

  btnSetAutoEco?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const r = await session.sendCmd(`SET_AUTO_ECO ${parseInt(numAutoEco?.value || "0", 10) || 0}`);
      log(`SET_AUTO_ECO OK -> ${r}`);
    } catch (e) { log("ERROR: " + errMsg(e)); }
  });

  btnSetKey?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const keyHex = (txtAesKey?.value || "").trim().toUpperCase() || generateAesKeyHex();
      if (txtAesKey) txtAesKey.value = keyHex;
      const r = await session.sendCmd(`SET_KEY ${keyHex}`);
      log(`SET_KEY OK -> ${r} (save this exact key on both boards!)`);
      await fetchInfo().catch(() => {});
    } catch (e) { log("ERROR: " + errMsg(e)); }
  });

  btnDisableEnc?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const r = await session.sendCmd("SET_KEY OFF");
      log(`SET_KEY OK -> ${r}`);
      await fetchInfo().catch(() => {});
    } catch (e) { log("ERROR: " + errMsg(e)); }
  });

  btnClearBonds?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const r = await session.sendCmd("CLEAR_BONDS");
      log(`CLEAR_BONDS OK -> ${r}`);
    } catch (e) { log("ERROR: " + errMsg(e)); }
  });

  btnUploadHostGif?.addEventListener("click", () => void uploadGif("host").catch((e) => { setProgress(0); log("ERROR: " + errMsg(e)); }));
  btnUploadDongleGif?.addEventListener("click", () => void uploadGif("dongle").catch((e) => { setProgress(0); log("ERROR: " + errMsg(e)); }));

  btnClearGif?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const r = await session.sendCmd("GIF_CLEAR", 10000);
      log(`GIF_CLEAR OK -> ${r} (reverted to built-in animation)`);
      await fetchInfo().catch(() => {});
    } catch (e) { log("ERROR: " + errMsg(e)); }
  });

  btnBootloader?.addEventListener("click", async () => {
    if (!session) return;
    try {
      await session.sendCmd("BOOTLOADER", 2000);
      log("Dongle rebooting into ROM Download Bootloader (ready to flash without BOOT button)!");
    } catch (e) { log("INFO: " + errMsg(e)); }
    await disconnect();
  });

  btnToggleBios?.addEventListener("click", async () => {
    if (!session) return;
    try {
      const next = currentInfo?.bios ? 0 : 1;
      await session.sendCmd(`SET_BIOS_MODE ${next}`, 2000);
      log(`Dongle switching to ${next ? "BIOS BOOT (pure boot keyboard, no CDC)" : "NORMAL"} mode and rebooting...`);
    } catch (e) { log("ERROR: " + errMsg(e)); }
    await disconnect();
  });

  btnReboot?.addEventListener("click", async () => {
    if (!session) return;
    try {
      await session.sendCmd("REBOOT", 2000);
      log("Device rebooting...");
    } catch {}
    await disconnect();
  });

  if (navigator.serial) {
    navigator.serial.addEventListener?.("connect", () => void refreshAuthorizedSummary());
    navigator.serial.addEventListener?.("disconnect", () => void refreshAuthorizedSummary());
  }

  setConnectedUi(false);
  void refreshAuthorizedSummary();
  return { disconnect };
}
