export interface WirelessStudioHandle {
  refreshLocalStatus(): Promise<void>;
  buildZgifBinary(target: "host" | "dongle"): Uint8Array | null;
}

interface EncodedGif {
  width: number;
  height: number;
  frames: number;
  delayMs: number;
  palette: Uint16Array;
  indices: Uint8Array;
}

export function initWirelessStudio(): WirelessStudioHandle {
  const gifDropzone = document.getElementById("gifDropzone") as HTMLElement;
  const gifFileInput = document.getElementById("gifFileInput") as HTMLInputElement;
  const gifMetaBadge = document.getElementById("gifMetaBadge") as HTMLElement;
  const gifSizeBadge = document.getElementById("gifSizeBadge") as HTMLElement;
  const rngHostCropY = document.getElementById("rngHostCropY") as HTMLInputElement;
  const rngDongleCropY = document.getElementById("rngDongleCropY") as HTMLInputElement;
  const rngGifDelay = document.getElementById("rngGifDelay") as HTMLInputElement;
  const rngGifMaxFrames = document.getElementById("rngGifMaxFrames") as HTMLInputElement;
  const lblHostCropY = document.getElementById("lblHostCropY") as HTMLElement;
  const lblDongleCropY = document.getElementById("lblDongleCropY") as HTMLElement;
  const lblGifDelay = document.getElementById("lblGifDelay") as HTMLElement;
  const lblGifMaxFrames = document.getElementById("lblGifMaxFrames") as HTMLElement;
  const btnGifPlayPause = document.getElementById("btnGifPlayPause") as HTMLButtonElement;
  const btnPreviewHostRot = document.getElementById("btnPreviewHostRot") as HTMLButtonElement;
  const btnPreviewDongleFlip = document.getElementById("btnPreviewDongleFlip") as HTMLButtonElement;
  const btnDlHostH = document.getElementById("btnDlHostH") as HTMLButtonElement;
  const btnDlDongleH = document.getElementById("btnDlDongleH") as HTMLButtonElement;
  const cvsHost = document.getElementById("cvsHostPreview") as HTMLCanvasElement;
  const cvsDongle = document.getElementById("cvsDonglePreview") as HTMLCanvasElement;
  const ctxHost = cvsHost.getContext("2d")!;
  const ctxDongle = cvsDongle.getContext("2d")!;

  let decodedFrames: ImageBitmap[] = [];
  let playing = true;
  let frameIdx = 0;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let hostPreviewRot = 0;
  let donglePreviewFlip = false;

  function getSubsampledFrames(): ImageBitmap[] {
    if (!decodedFrames.length) return [];
    const maxF = parseInt(rngGifMaxFrames.value, 10) || 22;
    if (decodedFrames.length <= maxF) return decodedFrames;
    const out: ImageBitmap[] = [];
    for (let i = 0; i < maxF; i++) {
      out.push(decodedFrames[Math.floor((i * decodedFrames.length) / maxF)]);
    }
    return out;
  }

  function computeCoverCrop(srcW: number, srcH: number, dstW: number, dstH: number, biasY: number) {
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

  function drawEvaHudHost(ctx: CanvasRenderingContext2D): void {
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
    ctx.fillText("RF |||||  |  EXT:USB", 6, 233);
  }

  function drawEvaHudDongle(ctx: CanvasRenderingContext2D): void {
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

  function renderPreviewFrame(): void {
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

  function restartPreviewTimer(): void {
    if (timerId) clearInterval(timerId);
    const delay = parseInt(rngGifDelay.value, 10) || 80;
    timerId = setInterval(() => {
      if (playing && decodedFrames.length > 0) {
        frameIdx = (frameIdx + 1) % Math.max(1, getSubsampledFrames().length);
        renderPreviewFrame();
      }
    }, delay);
  }

  async function loadGifFile(file: File): Promise<void> {
    decodedFrames.forEach((b) => b.close?.());
    decodedFrames = [];
    frameIdx = 0;

    const buf = await file.arrayBuffer();
    if (typeof ImageDecoder !== "undefined" && (file.type === "image/gif" || file.type === "image/webp")) {
      try {
        const decoder = new ImageDecoder({ data: buf, type: file.type });
        await decoder.tracks.ready;
        const count = decoder.tracks.selectedTrack?.frameCount || 1;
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
    renderPreviewFrame();
    restartPreviewTimer();
  }

  function encodeIndexedGif(dstW: number, dstH: number, biasY: number): EncodedGif {
    const frames = getSubsampledFrames();
    const delayMs = parseInt(rngGifDelay.value, 10) || 80;
    const off = document.createElement("canvas");
    off.width = dstW;
    off.height = dstH;
    const octx = off.getContext("2d", { willReadFrequently: true })!;
    octx.imageSmoothingEnabled = false;

    const allFrames: Uint16Array[] = [];
    const freq = new Map<number, number>();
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
    const palMap = new Map<number, number>();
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

  function buildZgifBinary(target: "host" | "dongle"): Uint8Array | null {
    if (!decodedFrames.length) return null;
    const isHost = target === "host";
    const enc = encodeIndexedGif(
      isHost ? 120 : 80,
      isHost ? 102 : 132,
      (parseInt(isHost ? rngHostCropY.value : rngDongleCropY.value, 10) || 0) / 100
    );
    const hdrSize = 528;
    const out = new Uint8Array(hdrSize + enc.indices.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x4649475a, true);
    view.setUint16(4, enc.width, true);
    view.setUint16(6, enc.height, true);
    view.setUint16(8, enc.frames, true);
    view.setUint16(10, enc.delayMs, true);
    view.setUint32(12, 0, true);
    for (let i = 0; i < 256; i++) {
      view.setUint16(16 + i * 2, enc.palette[i], true);
    }
    out.set(enc.indices, hdrSize);
    return out;
  }

  function buildIndexedHeader(prefix: string, dstW: number, dstH: number, biasY: number): string {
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
      const row: string[] = [];
      for (let j = 0; j < 16; j++) row.push("0x" + enc.palette[i + j].toString(16).toUpperCase().padStart(4, "0"));
      lines.push("    " + row.join(",") + ",");
    }
    lines.push("};", "", `static const uint8_t ${prefix}_frames[${enc.frames}][${frameSize}] = {`);

    for (let f = 0; f < enc.frames; f++) {
      lines.push("  {");
      const base = f * frameSize;
      let row: string[] = [];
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

  function downloadText(filename: string, text: string): void {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  gifDropzone.addEventListener("click", () => gifFileInput.click());
  gifDropzone.addEventListener("dragover", (e) => { e.preventDefault(); gifDropzone.classList.add("dragover"); });
  gifDropzone.addEventListener("dragleave", () => gifDropzone.classList.remove("dragover"));
  gifDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    gifDropzone.classList.remove("dragover");
    if (e.dataTransfer?.files[0]) void loadGifFile(e.dataTransfer.files[0]);
  });
  gifFileInput.addEventListener("change", () => {
    if (gifFileInput.files?.[0]) void loadGifFile(gifFileInput.files[0]);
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

  return {
    async refreshLocalStatus() {},
    buildZgifBinary,
  };
}
