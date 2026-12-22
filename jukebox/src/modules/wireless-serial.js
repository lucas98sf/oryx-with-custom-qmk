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

export function initWirelessSerial({ getZgifBinary, onLog = () => {} } = {}) {
  const statusBadge = document.getElementById("serialStatusBadge");
  const infoReadout = document.getElementById("serialInfoReadout");
  const btnConnect = document.getElementById("btnSerialConnect");
  const btnDisconnect = document.getElementById("btnSerialDisconnect");
  const btnInfo = document.getElementById("btnSerialInfo");
  const txtPeerMac = document.getElementById("txtSerialPeerMac");
  const btnSetPeer = document.getElementById("btnSerialSetPeer");
  const numAutoEco = document.getElementById("numSerialAutoEco");
  const btnSetAutoEco = document.getElementById("btnSerialSetAutoEco");
  const btnClearBonds = document.getElementById("btnSerialClearBonds");
  const btnUploadHostGif = document.getElementById("btnSerialUploadHostGif");
  const btnUploadDongleGif = document.getElementById("btnSerialUploadDongleGif");
  const btnClearGif = document.getElementById("btnSerialClearGif");
  const btnReboot = document.getElementById("btnSerialReboot");
  const progWrap = document.getElementById("serialProgressWrap");
  const progBar = document.getElementById("serialProgressBar");
  const logEl = document.getElementById("serialLog");

  if (!btnConnect) return {};

  let port = null;
  let reader = null;
  let writer = null;
  let readLoopActive = false;
  let lineBuf = "";
  let pendingResolve = null;
  let pendingTimer = null;
  let currentRole = null;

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
    progWrap.style.display = pct > 0 && pct < 100 ? "block" : (pct === 100 ? "block" : "none");
    progBar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  function setConnectedUi(connected) {
    if (statusBadge) {
      statusBadge.textContent = connected ? `SERIAL: ${currentRole ? currentRole.toUpperCase() : "CONNECTED"}` : "SERIAL: OFF";
      statusBadge.className = "badge " + (connected ? "ok" : "warn");
    }
    btnConnect.disabled = connected;
    btnDisconnect.disabled = !connected;
    [btnInfo, btnSetPeer, btnSetAutoEco, btnClearBonds, btnUploadHostGif, btnUploadDongleGif, btnClearGif, btnReboot].forEach(
      (b) => { if (b) b.disabled = !connected; }
    );
  }

  function handleLine(line) {
    const clean = line.trim();
    if (!clean) return;
    if ((clean.startsWith("OK ") || clean.startsWith("ERR ")) && pendingResolve) {
      const res = pendingResolve;
      pendingResolve = null;
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      res(clean);
    }
  }

  async function startReadLoop() {
    readLoopActive = true;
    const dec = new TextDecoder();
    try {
      while (readLoopActive && reader) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          lineBuf += dec.decode(value, { stream: true });
          const parts = lineBuf.split(/\r?\n/);
          lineBuf = parts.pop() || "";
          for (const p of parts) handleLine(p);
        }
      }
    } catch {
      // Port closed
    } finally {
      readLoopActive = false;
    }
  }

  async function sendCmd(cmd, timeoutMs = 4000) {
    if (!writer) throw new Error("Not connected");
    if (pendingResolve) throw new Error("Another serial command is in flight");
    const enc = new TextEncoder();
    const wait = new Promise((resolve, reject) => {
      pendingResolve = resolve;
      pendingTimer = setTimeout(() => {
        pendingResolve = null;
        reject(new Error(`Timeout waiting for reply to: ${cmd.split(" ")[0]}`));
      }, timeoutMs);
    });
    await writer.write(enc.encode(cmd + "\n"));
    const reply = await wait;
    if (reply.startsWith("ERR ")) {
      throw new Error(reply);
    }
    return reply.slice(3);
  }

  async function disconnect() {
    readLoopActive = false;
    try { if (reader) await reader.cancel(); } catch {}
    try { if (reader) reader.releaseLock(); } catch {}
    try { if (writer) writer.releaseLock(); } catch {}
    try { if (port) await port.close(); } catch {}
    reader = null;
    writer = null;
    port = null;
    currentRole = null;
    setConnectedUi(false);
    log("Disconnected.");
  }

  async function fetchInfo() {
    const raw = await sendCmd("INFO");
    const info = JSON.parse(raw);
    currentRole = info.role || "device";
    setConnectedUi(true);
    if (txtPeerMac && info.peer) txtPeerMac.value = info.peer;
    if (numAutoEco && typeof info.auto_eco === "number") numAutoEco.value = String(info.auto_eco);
    if (infoReadout) {
      infoReadout.textContent = `${info.role.toUpperCase()} | MAC ${info.mac} | PEER ${info.peer} | ${info.custom_gif ? "CUSTOM ZGIF" : "BUILT-IN"} (${info.w}×${info.h})`;
    }
    log(`INFO: ${raw}`);
  }

  async function uploadGif(target) {
    if (!getZgifBinary) throw new Error("GIF encoder not wired");
    const bin = getZgifBinary(target);
    if (!bin || !bin.length) {
      throw new Error("Load a GIF or image first in section 01 above!");
    }
    const crcHex = ieeeCrc32(bin).toString(16).toUpperCase().padStart(8, "0");
    log(`Starting ZGIF upload for ${target.toUpperCase()} (${Math.round(bin.length / 1024)} KB, CRC=${crcHex})...`);
    setProgress(1);
    await sendCmd(`GIF_BEGIN ${bin.length} ${crcHex}`, 15000);

    const CHUNK = 720; // 720 raw bytes -> 960 Base64 chars (well under 1536B line buffer)
    for (let off = 0; off < bin.length; off += CHUNK) {
      const slice = bin.subarray(off, Math.min(off + CHUNK, bin.length));
      await sendCmd("GIF_DATA " + bytesToBase64(slice), 5000);
      setProgress(Math.round(((off + slice.length) / bin.length) * 95));
    }
    await sendCmd("GIF_END", 10000);
    setProgress(100);
    log(`ZGIF UPLOAD COMPLETE (${target.toUpperCase()}). Animation reloaded live!`);
    await fetchInfo().catch(() => {});
  }

  btnConnect.addEventListener("click", async () => {
    if (!("serial" in navigator)) {
      log("ERROR: Web Serial is not supported in this browser (use Chrome/Edge).");
      return;
    }
    try {
      port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
      reader = port.readable.getReader();
      writer = port.writable.getWriter();
      startReadLoop();
      setConnectedUi(true);
      log("Connected at 115200 baud. Querying INFO...");
      await fetchInfo();
    } catch (err) {
      log("ERROR: " + err.message);
      await disconnect();
    }
  });

  btnDisconnect.addEventListener("click", disconnect);
  btnInfo.addEventListener("click", () => fetchInfo().catch((e) => log("ERROR: " + e.message)));

  btnSetPeer.addEventListener("click", async () => {
    const mac = (txtPeerMac.value || "").trim().toUpperCase();
    try {
      const r = await sendCmd(`SET_PEER ${mac}`);
      log(`SET_PEER OK -> ${r}`);
      await fetchInfo().catch(() => {});
    } catch (e) {
      log("ERROR: " + e.message);
    }
  });

  btnSetAutoEco.addEventListener("click", async () => {
    const sec = parseInt(numAutoEco.value, 10) || 0;
    try {
      const r = await sendCmd(`SET_AUTO_ECO ${sec}`);
      log(`SET_AUTO_ECO OK -> ${r}`);
    } catch (e) {
      log("ERROR: " + e.message);
    }
  });

  btnClearBonds.addEventListener("click", async () => {
    try {
      const r = await sendCmd("CLEAR_BONDS");
      log(`CLEAR_BONDS OK -> ${r}`);
    } catch (e) {
      log("ERROR: " + e.message);
    }
  });

  btnUploadHostGif.addEventListener("click", () => uploadGif("host").catch((e) => { setProgress(0); log("ERROR: " + e.message); }));
  btnUploadDongleGif.addEventListener("click", () => uploadGif("dongle").catch((e) => { setProgress(0); log("ERROR: " + e.message); }));

  btnClearGif.addEventListener("click", async () => {
    try {
      const r = await sendCmd("GIF_CLEAR", 10000);
      log(`GIF_CLEAR OK -> ${r} (reverted to built-in animation)`);
      await fetchInfo().catch(() => {});
    } catch (e) {
      log("ERROR: " + e.message);
    }
  });

  btnReboot.addEventListener("click", async () => {
    try {
      await sendCmd("REBOOT", 2000);
      log("Device rebooting...");
    } catch {}
    await disconnect();
  });

  setConnectedUi(false);
  return { disconnect };
}
