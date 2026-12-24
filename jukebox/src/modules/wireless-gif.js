export function initWirelessStudio() {
  const gifDropzone = document.getElementById("gifDropzone");
  const gifFileInput = document.getElementById("gifFileInput");
  const gifMetaBadge = document.getElementById("gifMetaBadge");
  const gifSizeBadge = document.getElementById("gifSizeBadge");
  const rngHostCropY = document.getElementById("rngHostCropY");
  const rngDongleCropY = document.getElementById("rngDongleCropY");
  const rngGifDelay = document.getElementById("rngGifDelay");
  const rngGifMaxFrames = document.getElementById("rngGifMaxFrames");
  const lblHostCropY = document.getElementById("lblHostCropY");
  const lblDongleCropY = document.getElementById("lblDongleCropY");
  const lblGifDelay = document.getElementById("lblGifDelay");
  const lblGifMaxFrames = document.getElementById("lblGifMaxFrames");
  const btnGifPlayPause = document.getElementById("btnGifPlayPause");
  const btnPreviewHostRot = document.getElementById("btnPreviewHostRot");
  const btnPreviewDongleFlip = document.getElementById("btnPreviewDongleFlip");
  const btnDlHostH = document.getElementById("btnDlHostH");
  const btnDlDongleH = document.getElementById("btnDlDongleH");
  const cvsHost = document.getElementById("cvsHostPreview");
  const cvsDongle = document.getElementById("cvsDonglePreview");
  const ctxHost = cvsHost.getContext("2d");
  const ctxDongle = cvsDongle.getContext("2d");

  const localApiBadge = document.getElementById("localApiBadge");
  const btnRefreshPorts = document.getElementById("btnRefreshPorts");
  const lblPorts = document.getElementById("lblPorts");
  const btnFlashHost = document.getElementById("btnFlashHost");
  const btnFlashDongle = document.getElementById("btnFlashDongle");
  const wirelessLog = document.getElementById("wirelessLog");

  let decodedFrames = [];
  let playing = true;
  let frameIdx = 0;
  let timerId = null;
  let hostPreviewRot = 0;
  let donglePreviewFlip = false;
  let localServerOk = false;

  function getSubsampledFrames() {
    if (!decodedFrames.length) return [];
    const maxF = parseInt(rngGifMaxFrames.value, 10) || 22;
    if (decodedFrames.length <= maxF) return decodedFrames;
    const out = [];
    for (let i = 0; i < maxF; i++) {
      out.push(decodedFrames[Math.floor((i * decodedFrames.length) / maxF)]);
    }
    return out;
  }

  function computeCoverCrop(srcW, srcH, dstW, dstH, biasY) {
    const srcAspect = srcW / srcH;
    const dstAspect = dstW / dstH;
    if (srcAspect > dstAspect) {
      const cropH = srcH;
      const cropW = Math.round(srcH * dstAspect);
      return { sx: Math.round((srcW - cropW) * 0.5), sy: 0, sw: cropW, sh: cropH };
    }
    const cropW = srcW;
    const cropH = Math.round(srcW / dstAspect);
    return { sx: 0, sy: Math.round((srcH - cropH) * biasY), sw: cropW, sh: cropH };
  }

  function drawEvaHudHost(ctx) {
    ctx.fillStyle = "#0a080c";
    ctx.fillRect(0, 0, 240, 16);
    ctx.fillStyle = "#dc1826";
    ctx.fillRect(0, 15, 240, 1);
    ctx.fillStyle = "#ff8200";
    ctx.font = "bold 9px monospace";
    ctx.fillText("EVA-02 // MAGI", 6, 11);
    ctx.fillText("[2.4GHz]", 186, 11);

    ctx.fillStyle = "#dc1826";
    ctx.fillRect(0, 220, 240, 1);
    ctx.fillStyle = "#0a080c";
    ctx.fillRect(0, 221, 240, 19);
    ctx.fillStyle = "#39d353";
    ctx.fillText("RF:SYNC | KB:OK", 6, 233);
  }

  function drawEvaHudDongle(ctx) {
    ctx.fillStyle = "#0a080c";
    ctx.fillRect(0, 0, 80, 12);
    ctx.fillStyle = "#dc1826";
    ctx.fillRect(0, 11, 80, 1);
    ctx.fillStyle = "#ff8200";
    ctx.font = "bold 8px monospace";
    ctx.fillText("EVA-02 2.4G", 5, 9);

    ctx.fillStyle = "#dc1826";
    ctx.fillRect(0, 144, 80, 1);
    ctx.fillStyle = "#0a080c";
    ctx.fillRect(0, 145, 80, 15);
    ctx.fillStyle = "#39d353";
    ctx.fillText("RF | USB |", 4, 155);
  }

  function renderPreviewFrame() {
    const frames = getSubsampledFrames();
    if (!frames.length) return;
    const bmp = frames[frameIdx % frames.length];

    ctxHost.save();
    ctxHost.clearRect(0, 0, 240, 240);
    ctxHost.translate(120, 120);
    ctxHost.rotate((hostPreviewRot * Math.PI) / 180);
    ctxHost.translate(-120, -120);
    const hc = computeCoverCrop(bmp.width, bmp.height, 240, 204, parseInt(rngHostCropY.value, 10) / 100);
    ctxHost.imageSmoothingEnabled = false;
    ctxHost.drawImage(bmp, hc.sx, hc.sy, hc.sw, hc.sh, 0, 16, 240, 204);
    drawEvaHudHost(ctxHost);
    ctxHost.restore();

    ctxDongle.save();
    ctxDongle.clearRect(0, 0, 80, 160);
    if (donglePreviewFlip) {
      ctxDongle.translate(40, 80);
      ctxDongle.rotate(Math.PI);
      ctxDongle.translate(-40, -80);
    }
    const dc = computeCoverCrop(bmp.width, bmp.height, 80, 132, parseInt(rngDongleCropY.value, 10) / 100);
    ctxDongle.imageSmoothingEnabled = false;
    ctxDongle.drawImage(bmp, dc.sx, dc.sy, dc.sw, dc.sh, 0, 12, 80, 132);
    drawEvaHudDongle(ctxDongle);
    ctxDongle.restore();
  }

  function restartPreviewTimer() {
    if (timerId) clearInterval(timerId);
    const delay = parseInt(rngGifDelay.value, 10) || 80;
    timerId = setInterval(() => {
      if (playing && decodedFrames.length > 0) {
        frameIdx = (frameIdx + 1) % Math.max(1, getSubsampledFrames().length);
        renderPreviewFrame();
      }
    }, delay);
  }

  async function loadGifFile(file) {
    decodedFrames.forEach((b) => b.close && b.close());
    decodedFrames = [];
    frameIdx = 0;

    const buf = await file.arrayBuffer();
    if ("ImageDecoder" in window && (file.type === "image/gif" || file.type === "image/webp")) {
      try {
        const decoder = new ImageDecoder({ data: buf, type: file.type });
        await decoder.tracks.ready;
        const count = decoder.tracks.selectedTrack.frameCount || 1;
        for (let i = 0; i < count; i++) {
          const res = await decoder.decode({ frameIndex: i });
          const bmp = await createImageBitmap(res.image);
          res.image.close();
          decodedFrames.push(bmp);
        }
        decoder.close();
      } catch {
        decodedFrames.push(await createImageBitmap(file));
      }
    } else {
      decodedFrames.push(await createImageBitmap(file));
    }

    const usedF = getSubsampledFrames().length;
    gifMetaBadge.textContent = `${file.name} (${decodedFrames[0].width}x${decodedFrames[0].height}, ${decodedFrames.length}F)`;
    gifSizeBadge.textContent = `HOST:${Math.round((120 * 102 * usedF) / 1024)}KB | DONGLE:${Math.round((80 * 132 * usedF) / 1024)}KB`;
    btnGifPlayPause.disabled = false;
    btnDlHostH.disabled = false;
    btnDlDongleH.disabled = false;
    updateFlashButtons();
    renderPreviewFrame();
    restartPreviewTimer();
  }

  function encodeIndexedGif(dstW, dstH, biasY) {
    const frames = getSubsampledFrames();
    const delayMs = parseInt(rngGifDelay.value, 10) || 80;
    const off = document.createElement("canvas");
    off.width = dstW;
    off.height = dstH;
    const octx = off.getContext("2d", { willReadFrequently: true });
    octx.imageSmoothingEnabled = false;

    const allFrames = [];
    const freq = new Map();
    for (const bmp of frames) {
      const c = computeCoverCrop(bmp.width, bmp.height, dstW, dstH, biasY);
      octx.clearRect(0, 0, dstW, dstH);
      octx.drawImage(bmp, c.sx, c.sy, c.sw, c.sh, 0, 0, dstW, dstH);
      const data = octx.getImageData(0, 0, dstW, dstH).data;
      const px = new Uint16Array(dstW * dstH);
      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const rgb565 = ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
        const be = ((rgb565 >> 8) & 0xff) | ((rgb565 & 0xff) << 8);
        px[p] = be;
        freq.set(be, (freq.get(be) || 0) + 1);
      }
      allFrames.push(px);
    }

    const sorted = Array.from(freq.entries()).sort((a, b) => b[1] - a[1]).slice(0, 256);
    const palette = new Uint16Array(256);
    const palR = new Int32Array(256), palG = new Int32Array(256), palB = new Int32Array(256);
    const palMap = new Map();
    const pCount = sorted.length;
    for (let i = 0; i < pCount; i++) {
      const be = sorted[i][0];
      palette[i] = be;
      palMap.set(be, i);
      const le = ((be >> 8) & 0xff) | ((be & 0xff) << 8);
      palR[i] = ((le >> 11) & 0x1f) << 3;
      palG[i] = ((le >> 5) & 0x3f) << 2;
      palB[i] = (le & 0x1f) << 3;
    }

    const frameSize = dstW * dstH;
    const indices = new Uint8Array(frames.length * frameSize);
    for (let f = 0; f < frames.length; f++) {
      const px = allFrames[f];
      const base = f * frameSize;
      for (let i = 0; i < px.length; i++) {
        const be = px[i];
        let ci = palMap.get(be);
        if (ci === undefined) {
          const le = ((be >> 8) & 0xff) | ((be & 0xff) << 8);
          const r = ((le >> 11) & 0x1f) << 3, g = ((le >> 5) & 0x3f) << 2, b = (le & 0x1f) << 3;
          let best = 0, bestD = 1e9;
          for (let p = 0; p < pCount; p++) {
            const dr = r - palR[p], dg = g - palG[p], db = b - palB[p];
            const d = dr * dr + dg * dg + db * db;
            if (d < bestD) { bestD = d; best = p; }
          }
          ci = best;
          palMap.set(be, ci);
        }
        indices[base + i] = ci;
      }
    }

    return { width: dstW, height: dstH, frames: frames.length, delayMs, palette, indices };
  }

  function buildZgifBinary(target) {
    if (!decodedFrames.length) return null;
    const isHost = target === "host";
    const enc = encodeIndexedGif(
      isHost ? 120 : 80,
      isHost ? 102 : 132,
      (parseInt(isHost ? rngHostCropY.value : rngDongleCropY.value, 10) || 0) / 100
    );
    const hdrSize = 528; // sizeof(wireless_gif_header_t)
    const out = new Uint8Array(hdrSize + enc.indices.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x4649475a, true); // 'ZGIF'
    view.setUint16(4, enc.width, true);
    view.setUint16(6, enc.height, true);
    view.setUint16(8, enc.frames, true);
    view.setUint16(10, enc.delayMs, true);
    view.setUint32(12, 0, true);
    for (let i = 0; i < 256; i++) {
      // Palette stored as little-endian uint16_t holding the big-endian RGB565 word
      view.setUint16(16 + i * 2, enc.palette[i], true);
    }
    out.set(enc.indices, hdrSize);
    return out;
  }

  function buildIndexedHeader(prefix, dstW, dstH, biasY) {
    const enc = encodeIndexedGif(dstW, dstH, biasY);
    const frameSize = enc.width * enc.height;
    const UP = prefix.toUpperCase();
    const lines = [
      "#pragma once",
      "#include <stdint.h>",
      "",
      `#define ${UP}_W ${enc.width}`,
      `#define ${UP}_H ${enc.height}`,
      `#define ${UP}_FRAMES ${enc.frames}`,
      `#define ${UP}_DELAY_MS ${enc.delayMs}`,
      "",
      `static const uint16_t ${prefix}_palette[256] = {`,
    ];
    for (let i = 0; i < 256; i += 16) {
      const row = [];
      for (let j = 0; j < 16; j++) row.push("0x" + enc.palette[i + j].toString(16).toUpperCase().padStart(4, "0"));
      lines.push("    " + row.join(",") + ",");
    }
    lines.push("};", "", `static const uint8_t ${prefix}_frames[${enc.frames}][${frameSize}] = {`);

    for (let f = 0; f < enc.frames; f++) {
      lines.push("  {");
      const base = f * frameSize;
      let row = [];
      for (let i = 0; i < frameSize; i++) {
        row.push("0x" + enc.indices[base + i].toString(16).toUpperCase().padStart(2, "0"));
        if (row.length === 24 || i === frameSize - 1) {
          lines.push("    " + row.join(",") + ",");
          row = [];
        }
      }
      lines.push("  },");
    }
    lines.push("};", "");
    return lines.join("\n");
  }

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function updateFlashButtons() {
    if (btnFlashHost) btnFlashHost.disabled = !localServerOk;
    if (btnFlashDongle) btnFlashDongle.disabled = !localServerOk;
  }

  async function refreshLocalStatus() {
    if (!localApiBadge) return;
    try {
      const r = await fetch("/api/wireless/status");
      if (!r.ok) throw new Error("not local");
      const data = await r.json();
      localServerOk = !!data.idfAvailable;
      localApiBadge.textContent = localServerOk ? "LOCAL IDF READY" : "LOCAL (NO IDF)";
      localApiBadge.className = "badge " + (localServerOk ? "ok" : "warn");
      lblPorts.textContent = `HOST: ${data.hostPort || "--"} | DONGLE: ${data.donglePort || "--"}`;
      wirelessLog.textContent = `LOCAL SERVER CONNECTED\nHOST COM  : ${data.hostPort || "NOT DETECTED"}\nDONGLE COM: ${data.donglePort || "NOT DETECTED (HOLD BOOT)"}`;
    } catch {
      localServerOk = false;
      localApiBadge.textContent = "STATIC / PAGES MODE";
      localApiBadge.className = "badge warn";
      wirelessLog.textContent = "Run jukebox\\jukebox.cmd locally for 1-click Build & Flash.\nYou can still preview and download .h files here.";
    }
    updateFlashButtons();
  }

  async function saveAndFlash(target) {
    btnFlashHost.disabled = true;
    btnFlashDongle.disabled = true;
    try {
      if (decodedFrames.length > 0) {
        wirelessLog.textContent = `ENCODING ${target.toUpperCase()} RGB565 HEADER...`;
        const content = target === "host"
          ? buildIndexedHeader("asuka_host", 120, 102, parseInt(rngHostCropY.value, 10) / 100)
          : buildIndexedHeader("asuka_dongle", 80, 132, parseInt(rngDongleCropY.value, 10) / 100);
        const saveRes = await fetch("/api/wireless/save-header", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target, content }),
        });
        const saveJson = await saveRes.json();
        if (!saveJson.ok) throw new Error(saveJson.error || "Save failed");
        wirelessLog.textContent = `SAVED ${saveJson.path} (${Math.round(saveJson.bytes / 1024)} KB).\nBUILDING & FLASHING ${target.toUpperCase()}...`;
      } else {
        wirelessLog.textContent = `BUILDING & FLASHING CURRENT ${target.toUpperCase()} FIRMWARE...`;
      }

      const flashRes = await fetch("/api/wireless/flash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
      const flashJson = await flashRes.json();
      wirelessLog.textContent = (flashJson.ok ? `FLASH OK (${flashJson.port})\n\n` : `FLASH FAILED (exit ${flashJson.exitCode})\n\n`) + (flashJson.output || "");
    } catch (err) {
      wirelessLog.textContent = "ERROR: " + err.message;
    } finally {
      updateFlashButtons();
    }
  }

  gifDropzone.addEventListener("click", () => gifFileInput.click());
  gifDropzone.addEventListener("dragover", (e) => { e.preventDefault(); gifDropzone.classList.add("dragover"); });
  gifDropzone.addEventListener("dragleave", () => gifDropzone.classList.remove("dragover"));
  gifDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    gifDropzone.classList.remove("dragover");
    if (e.dataTransfer.files[0]) loadGifFile(e.dataTransfer.files[0]);
  });
  gifFileInput.addEventListener("change", () => {
    if (gifFileInput.files[0]) loadGifFile(gifFileInput.files[0]);
  });

  rngHostCropY.addEventListener("input", () => { lblHostCropY.textContent = rngHostCropY.value + "%"; renderPreviewFrame(); });
  rngDongleCropY.addEventListener("input", () => { lblDongleCropY.textContent = rngDongleCropY.value + "%"; renderPreviewFrame(); });
  rngGifDelay.addEventListener("input", () => { lblGifDelay.textContent = rngGifDelay.value + "ms"; restartPreviewTimer(); });
  rngGifMaxFrames.addEventListener("input", () => {
    lblGifMaxFrames.textContent = rngGifMaxFrames.value;
    const usedF = getSubsampledFrames().length;
    if (usedF) gifSizeBadge.textContent = `HOST:${Math.round((120 * 102 * usedF) / 1024)}KB | DONGLE:${Math.round((80 * 132 * usedF) / 1024)}KB`;
    renderPreviewFrame();
  });

  btnGifPlayPause.addEventListener("click", () => {
    playing = !playing;
    btnGifPlayPause.textContent = playing ? "PAUSE PREVIEW" : "PLAY PREVIEW";
  });
  btnPreviewHostRot.addEventListener("click", () => {
    hostPreviewRot = (hostPreviewRot + 90) % 360;
    btnPreviewHostRot.textContent = `HOST PREVIEW: ${hostPreviewRot}\u00B0`;
    renderPreviewFrame();
  });
  btnPreviewDongleFlip.addEventListener("click", () => {
    donglePreviewFlip = !donglePreviewFlip;
    btnPreviewDongleFlip.textContent = `DONGLE PREVIEW: ${donglePreviewFlip ? 180 : 0}\u00B0`;
    renderPreviewFrame();
  });

  btnDlHostH.addEventListener("click", () => {
    downloadText("asuka_host_anim.h", buildIndexedHeader("asuka_host", 120, 102, parseInt(rngHostCropY.value, 10) / 100));
  });
  btnDlDongleH.addEventListener("click", () => {
    downloadText("asuka_dongle_anim.h", buildIndexedHeader("asuka_dongle", 80, 132, parseInt(rngDongleCropY.value, 10) / 100));
  });

  if (btnRefreshPorts) btnRefreshPorts.addEventListener("click", refreshLocalStatus);
  if (btnFlashHost) btnFlashHost.addEventListener("click", () => saveAndFlash("host"));
  if (btnFlashDongle) btnFlashDongle.addEventListener("click", () => saveAndFlash("dongle"));

  return { refreshLocalStatus, buildZgifBinary };
}
