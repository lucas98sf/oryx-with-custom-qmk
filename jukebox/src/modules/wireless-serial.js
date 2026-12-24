// Web Serial 115200 client for Wireless Host (UART0) and Dongle (TinyUSB CDC)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function ieeeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function generateAesKeyHex() {
  const key = new Uint8Array(16);
  crypto.getRandomValues(key);
  return Array.from(key, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
}

class SerialSession {
  constructor(port) {
    this.port = port;
    this.reader = null;
    this.writer = null;
    this.readLoopActive = false;
    this.lineBuf = "";
    this.pendingResolve = null;
    this.pendingTimer = null;
  }

  async open(baudRate = 115200) {
    await this.port.open({ baudRate });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this._startReadLoop();
  }

  _startReadLoop() {
    this.readLoopActive = true;
    const dec = new TextDecoder();
    (async () => {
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

  async sendCmd(cmd, timeoutMs = 4000) {
    if (!this.writer) throw new Error("Not connected");
    if (this.pendingResolve) throw new Error("Another serial command is in flight");
    const enc = new TextEncoder();
    const wait = new Promise((resolve, reject) => {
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

  async uploadGif(bin, onProgress = () => {}) {
    const crcHex = ieeeCrc32(bin).toString(16).toUpperCase().padStart(8, "0");
    onProgress(1);
    await this.sendCmd(`GIF_BEGIN ${bin.length} ${crcHex}`, 15000);
    const CHUNK = 720; // 720 raw bytes -> 960 Base64 chars (< 1536B line buffer)
    for (let off = 0; off < bin.length; off += CHUNK) {
      const slice = bin.subarray(off, Math.min(off + CHUNK, bin.length));
      await this.sendCmd("GIF_DATA " + bytesToBase64(slice), 5000);
      onProgress(Math.round(((off + slice.length) / bin.length) * 95));
    }
    await this.sendCmd("GIF_END", 10000);
    onProgress(100);
    return crcHex;
  }

  async close() {
    this.readLoopActive = false;
    if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    try { if (this.reader) await this.reader.cancel(); } catch {}
    try { if (this.reader) this.reader.releaseLock(); } catch {}
    try { if (this.writer) this.writer.releaseLock(); } catch {}
    try { if (this.port) await this.port.close(); } catch {}
    this.reader = null;
    this.writer = null;
  }
}

export function initWirelessSerial({ getZgifBinary, onLog = () => {} } = {}) {
  const statusBadge = document.getElementById("serialStatusBadge");
  const infoReadout = document.getElementById("serialInfoReadout");
  const btnConnect = document.getElementById("btnSerialConnect");
  const btnDisconnect = document.getElementById("btnSerialDisconnect");
  const btnAutoPair = document.getElementById("btnSerialAutoPair");
  const btnUploadBothGifs = document.getElementById("btnSerialUploadBothGifs");
  const btnInfo = document.getElementById("btnSerialInfo");
  const txtPeerMac = document.getElementById("txtSerialPeerMac");
  const btnSetPeer = document.getElementById("btnSerialSetPeer");
  const numAutoEco = document.getElementById("numSerialAutoEco");
  const btnSetAutoEco = document.getElementById("btnSerialSetAutoEco");
  const txtAesKey = document.getElementById("txtSerialAesKey");
  const btnSetKey = document.getElementById("btnSerialSetKey");
  const btnDisableEnc = document.getElementById("btnSerialDisableEnc");
  const btnClearBonds = document.getElementById("btnSerialClearBonds");
  const btnUploadHostGif = document.getElementById("btnSerialUploadHostGif");
  const btnUploadDongleGif = document.getElementById("btnSerialUploadDongleGif");
  const btnClearGif = document.getElementById("btnSerialClearGif");
  const btnBootloader = document.getElementById("btnSerialBootloader");
  const btnToggleBios = document.getElementById("btnSerialToggleBios");
  const btnReboot = document.getElementById("btnSerialReboot");
  const progWrap = document.getElementById("serialProgressWrap");
  const progBar = document.getElementById("serialProgressBar");
  const logEl = document.getElementById("serialLog");

  if (!btnConnect) return {};

  let session = null;
  let currentInfo = null;

  function log(msg) {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    if (logEl) {
      logEl.textContent = (logEl.textContent ? logEl.textContent + "\n" : "") + line;
      logEl.scrollTop = logEl.scrollHeight;
    }
    onLog(msg);
  }

  function setProgress(pct) {
    if (!progWrap || !progBar) return;
    progWrap.style.display = pct > 0 ? "block" : "none";
    progBar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  function setConnectedUi(connected) {
    const role = currentInfo?.role || "";
    if (statusBadge) {
      statusBadge.textContent = connected ? `SERIAL: ${role ? role.toUpperCase() : "CONNECTED"}` : "SERIAL: OFF";
      statusBadge.className = "badge " + (connected ? "ok" : "warn");
    }
    btnConnect.disabled = connected;
    btnDisconnect.disabled = !connected;
    [
      btnInfo, btnSetPeer, btnSetAutoEco, btnSetKey, btnDisableEnc,
      btnUploadHostGif, btnUploadDongleGif, btnClearGif, btnReboot,
    ].forEach((b) => { if (b) b.disabled = !connected; });
    if (btnClearBonds) btnClearBonds.disabled = !(connected && role === "host");
    if (btnToggleBios) btnToggleBios.disabled = !(connected && role === "dongle");
    if (btnBootloader) btnBootloader.disabled = !(connected && role === "dongle");
  }

  async function disconnect() {
    if (session) {
      await session.close();
      session = null;
    }
    currentInfo = null;
    setConnectedUi(false);
    log("Disconnected.");
  }

  async function fetchInfo() {
    if (!session) throw new Error("Not connected");
    const raw = await session.sendCmd("INFO");
    const info = JSON.parse(raw);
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
        parts.push(info.usb ? `USB (${(info.usb_mv / 1000).toFixed(2)}V)` : `BAT ${info.bat_pct}% (${(info.bat_mv / 1000).toFixed(2)}V)`);
      }
      if (typeof info.bios === "boolean") {
        parts.push(info.bios ? "BIOS BOOT" : "NORMAL USB");
      }
      parts.push(`${info.custom_gif ? "CUSTOM ZGIF" : "BUILT-IN"} (${info.w}×${info.h})`);
      infoReadout.textContent = parts.join(" | ");
    }
    log(`INFO: ${raw}`);
    return info;
  }

  async function uploadGif(target) {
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
    if (!("serial" in navigator)) {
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
      log("ERROR: " + err.message);
      await disconnect();
    }
  });

  async function probePortRole(port) {
    const s = new SerialSession(port);
    try {
      await s.open(115200);
      const info = JSON.parse(await s.sendCmd("INFO", 1500));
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

  async function discoverGrantedBoards(seed = { host: null, dongle: null }) {
    const found = { host: seed.host || null, dongle: seed.dongle || null };
    const checked = new Set();
    for (const key of ["host", "dongle"]) {
      if (found[key]) {
        checked.add(found[key]);
        const res = await probePortRole(found[key]);
        if (!res || res.info.role !== key) found[key] = null;
      }
    }
    if (found.host && found.dongle) return found;
    if (!navigator.serial.getPorts) return found;
    const ports = await navigator.serial.getPorts();
    for (const port of ports) {
      if (checked.has(port)) continue;
      checked.add(port);
      const res = await probePortRole(port);
      if (res && !found[res.info.role]) {
        found[res.info.role] = res.port;
      }
      if (found.host && found.dongle) break;
    }
    return found;
  }

  async function resolveBothBoards(state, btn, defaultLabel, step2Prefix) {
    let boards = await discoverGrantedBoards(state);
    if (!boards.host || !boards.dongle) {
      const pickedPort = await navigator.serial.requestPort();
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
    return boards;
  }

  const pendingPair = { host: null, dongle: null };
  const pendingDualGif = { host: null, dongle: null };

  if (btnAutoPair) {
    btnAutoPair.addEventListener("click", async () => {
      if (!("serial" in navigator)) {
        log("ERROR: Web Serial is not supported in this browser.");
        return;
      }
      if (session) await disconnect();
      let hostS = null, dglS = null;
      try {
        const boards = await resolveBothBoards(pendingPair, btnAutoPair, "AUTO-PAIR & ENCRYPT", "PICK");
        if (!boards) return;

        hostS = new SerialSession(boards.host);
        dglS = new SerialSession(boards.dongle);
        await hostS.open(115200);
        await dglS.open(115200);
        const hostInfo = JSON.parse(await hostS.sendCmd("INFO"));
        const dglInfo = JSON.parse(await dglS.sendCmd("INFO"));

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
        log("AUTO-PAIR ERROR: " + err.message);
      } finally {
        if (hostS) await hostS.close();
        if (dglS) await dglS.close();
      }
    });
  }

  if (btnUploadBothGifs) {
    btnUploadBothGifs.addEventListener("click", async () => {
      if (!("serial" in navigator)) {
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
      let hostS = null, dglS = null;
      try {
        const boards = await resolveBothBoards(pendingDualGif, btnUploadBothGifs, "UPLOAD GIF TO BOTH", "GIF PICK");
        if (!boards) return;

        hostS = new SerialSession(boards.host);
        dglS = new SerialSession(boards.dongle);
        await hostS.open(115200);
        await dglS.open(115200);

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
        log("DUAL GIF ERROR: " + err.message);
      } finally {
        if (hostS) await hostS.close();
        if (dglS) await dglS.close();
      }
    });
  }

  btnDisconnect.addEventListener("click", disconnect);
  btnInfo.addEventListener("click", () => fetchInfo().catch((e) => log("ERROR: " + e.message)));

  btnSetPeer.addEventListener("click", async () => {
    try {
      const r = await session.sendCmd(`SET_PEER ${(txtPeerMac.value || "").trim().toUpperCase()}`);
      log(`SET_PEER OK -> ${r}`);
      await fetchInfo().catch(() => {});
    } catch (e) { log("ERROR: " + e.message); }
  });

  btnSetAutoEco.addEventListener("click", async () => {
    try {
      const r = await session.sendCmd(`SET_AUTO_ECO ${parseInt(numAutoEco.value, 10) || 0}`);
      log(`SET_AUTO_ECO OK -> ${r}`);
    } catch (e) { log("ERROR: " + e.message); }
  });

  if (btnSetKey) {
    btnSetKey.addEventListener("click", async () => {
      try {
        const keyHex = (txtAesKey?.value || "").trim().toUpperCase() || generateAesKeyHex();
        if (txtAesKey) txtAesKey.value = keyHex;
        const r = await session.sendCmd(`SET_KEY ${keyHex}`);
        log(`SET_KEY OK -> ${r} (save this exact key on both boards!)`);
        await fetchInfo().catch(() => {});
      } catch (e) { log("ERROR: " + e.message); }
    });
  }

  if (btnDisableEnc) {
    btnDisableEnc.addEventListener("click", async () => {
      try {
        const r = await session.sendCmd("SET_KEY OFF");
        log(`SET_KEY OK -> ${r}`);
        await fetchInfo().catch(() => {});
      } catch (e) { log("ERROR: " + e.message); }
    });
  }

  btnClearBonds.addEventListener("click", async () => {
    try {
      const r = await session.sendCmd("CLEAR_BONDS");
      log(`CLEAR_BONDS OK -> ${r}`);
    } catch (e) { log("ERROR: " + e.message); }
  });

  btnUploadHostGif.addEventListener("click", () => uploadGif("host").catch((e) => { setProgress(0); log("ERROR: " + e.message); }));
  btnUploadDongleGif.addEventListener("click", () => uploadGif("dongle").catch((e) => { setProgress(0); log("ERROR: " + e.message); }));

  btnClearGif.addEventListener("click", async () => {
    try {
      const r = await session.sendCmd("GIF_CLEAR", 10000);
      log(`GIF_CLEAR OK -> ${r} (reverted to built-in animation)`);
      await fetchInfo().catch(() => {});
    } catch (e) { log("ERROR: " + e.message); }
  });

  if (btnBootloader) {
    btnBootloader.addEventListener("click", async () => {
      try {
        await session.sendCmd("BOOTLOADER", 2000);
        log("Dongle rebooting into ROM Download Bootloader (ready to flash without BOOT button)!");
      } catch (e) { log("INFO: " + e.message); }
      await disconnect();
    });
  }

  if (btnToggleBios) {
    btnToggleBios.addEventListener("click", async () => {
      try {
        const next = currentInfo?.bios ? 0 : 1;
        await session.sendCmd(`SET_BIOS_MODE ${next}`, 2000);
        log(`Dongle switching to ${next ? "BIOS BOOT (pure boot keyboard, no CDC)" : "NORMAL"} mode and rebooting...`);
      } catch (e) { log("ERROR: " + e.message); }
      await disconnect();
    });
  }

  btnReboot.addEventListener("click", async () => {
    try {
      await session.sendCmd("REBOOT", 2000);
      log("Device rebooting...");
    } catch {}
    await disconnect();
  });

  setConnectedUi(false);
  return { disconnect };
}
