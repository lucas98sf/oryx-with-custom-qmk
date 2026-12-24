// Effect + effect/ui Dual-LCD GIF/PNG converter & live preview studio
import { Context, Data, Duration, Effect, Layer, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlFiles } from "effect/ui/html";
import { GifBinaryProvider, WirelessSerialPanel } from "./wireless-serial";

export class GifError extends Data.TaggedError("GifError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface EncodedGif {
  readonly width: number;
  readonly height: number;
  readonly frames: number;
  readonly delayMs: number;
  readonly palette: Uint16Array;
  readonly indices: Uint8Array;
}

export interface GifConfig {
  hostCropY: number;
  dongleCropY: number;
  delayMs: number;
  maxFrames: number;
}

export interface GifStoreShape {
  readonly loadFile: (file: File) => Effect.Effect<{ readonly width: number; readonly height: number; readonly totalFrames: number }, GifError>;
  readonly setConfig: (cfg: GifConfig) => void;
  readonly renderHost: (canvas: HTMLCanvasElement, frameIdx: number, rotDeg: number) => void;
  readonly renderDongle: (canvas: HTMLCanvasElement, frameIdx: number, flip: boolean) => void;
  readonly buildZgifBinary: (target: "host" | "dongle") => Uint8Array | null;
  readonly buildIndexedHeader: (target: "host" | "dongle") => string;
}

export class GifStoreService extends Context.Service<GifStoreService, GifStoreShape>()("studio/GifStoreService") {}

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

export const GifStoreLive = Layer.sync(GifStoreService, () => {
  let decodedFrames: ImageBitmap[] = [];
  let cfg: GifConfig = { hostCropY: 4, dongleCropY: 0, delayMs: 80, maxFrames: 22 };

  function getSubsampledFrames(): ImageBitmap[] {
    if (!decodedFrames.length) return [];
    const maxF = Math.max(1, cfg.maxFrames || 22);
    if (decodedFrames.length <= maxF) return decodedFrames;
    const out: ImageBitmap[] = [];
    for (let i = 0; i < maxF; i++) {
      out.push(decodedFrames[Math.floor((i * decodedFrames.length) / maxF)]);
    }
    return out;
  }

  function encodeIndexedGif(dstW: number, dstH: number, biasY: number): EncodedGif {
    const frames = getSubsampledFrames();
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
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const rgb565 = ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
        const be = ((rgb565 >> 8) & 0xff) | ((rgb565 & 0xff) << 8);
        px[p] = be;
        freq.set(be, (freq.get(be) || 0) + 1);
      }
      allFrames.push(px);
    }

    const sorted = Array.from(freq.entries()).sort((a, b) => b[1] - a[1]).slice(0, 256);
    const palette = new Uint16Array(256);
    const palR = new Int32Array(256);
    const palG = new Int32Array(256);
    const palB = new Int32Array(256);
    const palMap = new Map<number, number>();
    for (let i = 0; i < sorted.length; i++) {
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
          const r = ((le >> 11) & 0x1f) << 3;
          const g = ((le >> 5) & 0x3f) << 2;
          const b = (le & 0x1f) << 3;
          let best = 0;
          let bestD = 1e9;
          for (let p = 0; p < sorted.length; p++) {
            const dr = r - palR[p];
            const dg = g - palG[p];
            const db = b - palB[p];
            const d = dr * dr + dg * dg + db * db;
            if (d < bestD) {
              bestD = d;
              best = p;
            }
          }
          ci = best;
          palMap.set(be, ci);
        }
        indices[base + i] = ci;
      }
    }
    return { width: dstW, height: dstH, frames: frames.length, delayMs: cfg.delayMs || 80, palette, indices };
  }

  return {
    loadFile: (file) =>
      Effect.tryPromise({
        try: async () => {
          decodedFrames.forEach((b) => b.close?.());
          decodedFrames = [];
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
          const first = decodedFrames[0];
          return { width: first.width, height: first.height, totalFrames: decodedFrames.length };
        },
        catch: (cause) =>
          new GifError({ message: cause instanceof Error ? cause.message : "Failed to decode image/GIF", cause }),
      }),

    setConfig: (next) => {
      cfg = next;
    },

    renderHost: (canvas, frameIdx, rotDeg) => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const frames = getSubsampledFrames();
      if (!frames.length) return;
      const bmp = frames[frameIdx % frames.length];
      ctx.save();
      ctx.clearRect(0, 0, 240, 240);
      ctx.translate(120, 120);
      ctx.rotate((rotDeg * Math.PI) / 180);
      ctx.translate(-120, -120);
      const hc = computeCoverCrop(bmp.width, bmp.height, 240, 204, cfg.hostCropY / 100);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(bmp, hc.sx, hc.sy, hc.sw, hc.sh, 0, 16, 240, 204);
      drawEvaHudHost(ctx);
      ctx.restore();
    },

    renderDongle: (canvas, frameIdx, flip) => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const frames = getSubsampledFrames();
      if (!frames.length) return;
      const bmp = frames[frameIdx % frames.length];
      ctx.save();
      ctx.clearRect(0, 0, 80, 160);
      if (flip) {
        ctx.translate(40, 80);
        ctx.rotate(Math.PI);
        ctx.translate(-40, -80);
      }
      const dc = computeCoverCrop(bmp.width, bmp.height, 80, 132, cfg.dongleCropY / 100);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(bmp, dc.sx, dc.sy, dc.sw, dc.sh, 0, 12, 80, 132);
      drawEvaHudDongle(ctx);
      ctx.restore();
    },

    buildZgifBinary: (target) => {
      if (!decodedFrames.length) return null;
      const isHost = target === "host";
      const enc = encodeIndexedGif(
        isHost ? 120 : 80,
        isHost ? 102 : 132,
        (isHost ? cfg.hostCropY : cfg.dongleCropY) / 100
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
    },

    buildIndexedHeader: (target) => {
      const isHost = target === "host";
      const prefix = isHost ? "asuka_host" : "asuka_dongle";
      const enc = encodeIndexedGif(
        isHost ? 120 : 80,
        isHost ? 102 : 132,
        (isHost ? cfg.hostCropY : cfg.dongleCropY) / 100
      );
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
    },
  };
});

export const GifBinaryProviderLive = Layer.effect(
  GifBinaryProvider,
  Effect.map(GifStoreService, (store) => ({ buildZgifBinary: store.buildZgifBinary }))
);

// --- effect/ui Component: WirelessTab ---
const WirelessProps = Schema.Struct({
  visible: Schema.Boolean,
});

const WirelessModel = Schema.Struct({
  fileName: Schema.String,
  srcWidth: Schema.Number,
  srcHeight: Schema.Number,
  totalFrames: Schema.Number,
  hostCropY: Schema.Number,
  dongleCropY: Schema.Number,
  delayMs: Schema.Number,
  maxFrames: Schema.Number,
  playing: Schema.Boolean,
  frameIdx: Schema.Number,
  hostPreviewRot: Schema.Number,
  donglePreviewFlip: Schema.Boolean,
  dragOver: Schema.Boolean,
});

const WirelessMessage = UiSchema.TaggedEnum({
  ClickedDropzone: {},
  FilesSelected: { files: Schema.Array(Schema.instanceOf(File)) },
  DragState: { over: Schema.Boolean },
  FileLoaded: { name: Schema.String, width: Schema.Number, height: Schema.Number, totalFrames: Schema.Number },
  FileLoadFailed: {},
  HostCropChanged: { value: Schema.String },
  DongleCropChanged: { value: Schema.String },
  DelayChanged: { value: Schema.String },
  MaxFramesChanged: { value: Schema.String },
  ToggledPlay: {},
  RotatedHost: {},
  FlippedDongle: {},
  Tick: {},
  DownloadHeader: { target: Schema.Literals(["host", "dongle"]) },
});

class LoadGifFileCmd extends Command.Service<LoadGifFileCmd>()("studio/LoadGifFile", {
  args: { file: Schema.instanceOf(File), cfg: Schema.Struct({ hostCropY: Schema.Number, dongleCropY: Schema.Number, delayMs: Schema.Number, maxFrames: Schema.Number }) },
  success: WirelessMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* GifStoreService;
      return ({ file, cfg }) => {
        store.setConfig(cfg);
        return store.loadFile(file).pipe(
          Effect.match({
            onSuccess: ({ width, height, totalFrames }) =>
              WirelessMessage.FileLoaded({ name: file.name, width, height, totalFrames }),
            onFailure: () => WirelessMessage.FileLoadFailed(),
          })
        );
      };
    })
  );
}

class SyncGifConfigCmd extends Command.Service<SyncGifConfigCmd>()("studio/SyncGifConfig", {
  args: { hostCropY: Schema.Number, dongleCropY: Schema.Number, delayMs: Schema.Number, maxFrames: Schema.Number },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* GifStoreService;
      return (cfg) =>
        Effect.sync(() => {
          store.setConfig(cfg);
        });
    })
  );
}

class DownloadGifHeaderCmd extends Command.Service<DownloadGifHeaderCmd>()("studio/DownloadGifHeader", {
  args: { target: Schema.Literals(["host", "dongle"]) },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* GifStoreService;
      return ({ target }) => {
        const text = store.buildIndexedHeader(target);
        const filename = target === "host" ? "asuka_host_anim.h" : "asuka_dongle_anim.h";
        return HtmlFiles.download(new File([text], filename, { type: "text/plain;charset=utf-8" }));
      };
    })
  );
}

const CanvasDrawArgs = Schema.Struct({
  frameIdx: Schema.Number,
  totalFrames: Schema.Number,
  hostCropY: Schema.Number,
  dongleCropY: Schema.Number,
  maxFrames: Schema.Number,
  rot: Schema.Number,
  flip: Schema.Boolean,
});

const DrawHostCanvas = Mount.make(
  "wireless/DrawHostCanvas",
  { args: CanvasDrawArgs },
  (canvas: HTMLCanvasElement, _args, changes) =>
    Effect.gen(function* () {
      const store = yield* GifStoreService;
      yield* Stream.runForEach(changes, (a) =>
        Effect.sync(() => {
          if (a.totalFrames > 0) store.renderHost(canvas, a.frameIdx, a.rot);
        })
      );
      return Component.noop;
    })
);

const DrawDongleCanvas = Mount.make(
  "wireless/DrawDongleCanvas",
  { args: CanvasDrawArgs },
  (canvas: HTMLCanvasElement, _args, changes) =>
    Effect.gen(function* () {
      const store = yield* GifStoreService;
      yield* Stream.runForEach(changes, (a) =>
        Effect.sync(() => {
          if (a.totalFrames > 0) store.renderDongle(canvas, a.frameIdx, a.flip);
        })
      );
      return Component.noop;
    })
);

export const WirelessTab = Html.component({
  name: "WirelessTab",
  props: WirelessProps,
  model: WirelessModel,
  message: WirelessMessage,
}).make({
  init: () => ({
    fileName: "",
    srcWidth: 0,
    srcHeight: 0,
    totalFrames: 0,
    hostCropY: 4,
    dongleCropY: 0,
    delayMs: 80,
    maxFrames: 22,
    playing: true,
    frameIdx: 0,
    hostPreviewRot: 0,
    donglePreviewFlip: false,
    dragOver: false,
  }),

  subscriptions: ({ model }) => [
    model.playing &&
      model.totalFrames > 1 &&
      Subscription.make("gif-preview-tick", [model.delayMs, model.totalFrames], ([delayMs]) =>
        Stream.tick(Duration.millis(Math.max(40, delayMs))).pipe(Stream.as(WirelessMessage.Tick()))
      ),
  ],

  update: ($, message) => {
    const syncCfg = (next: typeof WirelessModel.Type) =>
      $.set(next).run(
        SyncGifConfigCmd.make({
          hostCropY: next.hostCropY,
          dongleCropY: next.dongleCropY,
          delayMs: next.delayMs,
          maxFrames: next.maxFrames,
        })
      );

    return WirelessMessage.match(message, {
      ClickedDropzone: () =>
        $.run(
          HtmlFiles.pick(({ files }) => WirelessMessage.FilesSelected({ files }), {
            accept: [".gif", ".png", ".jpg", ".jpeg", ".webp", "image/*"],
          })
        ),
      FilesSelected: ({ files }) => {
        const file = files[0];
        if (!file) return $.model;
        return $.set({ ...$.model, dragOver: false }).run(
          LoadGifFileCmd.make({
            file,
            cfg: {
              hostCropY: $.model.hostCropY,
              dongleCropY: $.model.dongleCropY,
              delayMs: $.model.delayMs,
              maxFrames: $.model.maxFrames,
            },
          })
        );
      },
      DragState: ({ over }) => ({ ...$.model, dragOver: over }),
      FileLoaded: ({ name, width, height, totalFrames }) => ({
        ...$.model,
        fileName: name,
        srcWidth: width,
        srcHeight: height,
        totalFrames,
        frameIdx: 0,
      }),
      FileLoadFailed: () => $.model,
      HostCropChanged: ({ value }) => syncCfg({ ...$.model, hostCropY: parseInt(value, 10) || 0 }),
      DongleCropChanged: ({ value }) => syncCfg({ ...$.model, dongleCropY: parseInt(value, 10) || 0 }),
      DelayChanged: ({ value }) => syncCfg({ ...$.model, delayMs: parseInt(value, 10) || 80 }),
      MaxFramesChanged: ({ value }) => syncCfg({ ...$.model, maxFrames: parseInt(value, 10) || 22 }),
      ToggledPlay: () => ({ ...$.model, playing: !$.model.playing }),
      RotatedHost: () => ({ ...$.model, hostPreviewRot: ($.model.hostPreviewRot + 90) % 360 }),
      FlippedDongle: () => ({ ...$.model, donglePreviewFlip: !$.model.donglePreviewFlip }),
      Tick: () => {
        const used = Math.max(1, Math.min($.model.totalFrames, $.model.maxFrames));
        return { ...$.model, frameIdx: ($.model.frameIdx + 1) % used };
      },
      DownloadHeader: ({ target }) => $.run(DownloadGifHeaderCmd.make({ target })),
    });
  },

  view: (h, model) => {
    const usedF = Math.min(model.totalFrames, model.maxFrames);
    const hasFile = model.totalFrames > 0;
    const canvasArgs = {
      frameIdx: model.frameIdx,
      totalFrames: model.totalFrames,
      hostCropY: model.hostCropY,
      dongleCropY: model.dongleCropY,
      maxFrames: model.maxFrames,
      rot: model.hostPreviewRot,
      flip: model.donglePreviewFlip,
    };

    return h.div
      .attr("id", "tabWireless")
      .style({ display: h.props.visible ? "grid" : "none", gap: "14px" })
      .children(
        h.div.class("wireless-workspace").children(
          h.div.class("wireless-col").children(
            h.div.class("card").children(
              h.h2.children(
                h.span.children("01 // LOAD GIF OR IMAGE"),
                h.span
                  .attr("id", "gifMetaBadge")
                  .class("badge")
                  .children(hasFile ? `${model.fileName} (${model.srcWidth}x${model.srcHeight}, ${model.totalFrames}F)` : "NO FILE")
              ),
              h.div
                .attr("id", "gifDropzone")
                .class("dropzone", model.dragOver && "dragover")
                .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
                .on("dragenter", () => WirelessMessage.DragState({ over: true }))
                .on("dragleave", () => WirelessMessage.DragState({ over: false }))
                .on("drop", ({ files }) => WirelessMessage.FilesSelected({ files }))
                .on("click", WirelessMessage.ClickedDropzone())
                .children(
                  h.div.style({ fontWeight: "700", fontFamily: "var(--mono)", marginBottom: "4px" }).children("DROP ANIMATED .GIF OR .PNG HERE // CLICK TO BROWSE"),
                  h.div.class("muted").children("Decodes all frames in-browser into lossless 8-bit RGB565 indexed headers.")
                ),
              h.div.class("controls-grid").children(
                h.label.class("ctrl").children(
                  h.span.children("Host Crop Y: ", h.span.attr("id", "lblHostCropY").class("val").children(`${model.hostCropY}%`)),
                  h.input
                    .attr("id", "rngHostCropY")
                    .attr("type", "range")
                    .attr("min", "0")
                    .attr("max", "100")
                    .value(String(model.hostCropY))
                    .on("input", ({ value }) => WirelessMessage.HostCropChanged({ value }))
                ),
                h.label.class("ctrl").children(
                  h.span.children("Dongle Crop Y: ", h.span.attr("id", "lblDongleCropY").class("val").children(`${model.dongleCropY}%`)),
                  h.input
                    .attr("id", "rngDongleCropY")
                    .attr("type", "range")
                    .attr("min", "0")
                    .attr("max", "100")
                    .value(String(model.dongleCropY))
                    .on("input", ({ value }) => WirelessMessage.DongleCropChanged({ value }))
                ),
                h.label.class("ctrl").children(
                  h.span.children("Frame Delay: ", h.span.attr("id", "lblGifDelay").class("val").children(`${model.delayMs}ms`)),
                  h.input
                    .attr("id", "rngGifDelay")
                    .attr("type", "range")
                    .attr("min", "40")
                    .attr("max", "250")
                    .attr("step", "10")
                    .value(String(model.delayMs))
                    .on("input", ({ value }) => WirelessMessage.DelayChanged({ value }))
                ),
                h.label.class("ctrl").children(
                  h.span.children("Max Frames: ", h.span.attr("id", "lblGifMaxFrames").class("val").children(String(model.maxFrames))),
                  h.input
                    .attr("id", "rngGifMaxFrames")
                    .attr("type", "range")
                    .attr("min", "1")
                    .attr("max", "100")
                    .value(String(model.maxFrames))
                    .on("input", ({ value }) => WirelessMessage.MaxFramesChanged({ value }))
                )
              ),
              h.div.class("btn-row").children(
                h.button.attr("id", "btnGifPlayPause").attr("type", "button").disabled(!hasFile).on("click", WirelessMessage.ToggledPlay()).children(model.playing ? "PAUSE PREVIEW" : "PLAY PREVIEW"),
                h.button.attr("id", "btnPreviewHostRot").attr("type", "button").on("click", WirelessMessage.RotatedHost()).children(`HOST PREVIEW: ${model.hostPreviewRot}\u00B0`),
                h.button.attr("id", "btnPreviewDongleFlip").attr("type", "button").on("click", WirelessMessage.FlippedDongle()).children(`DONGLE PREVIEW: ${model.donglePreviewFlip ? 180 : 0}\u00B0`),
                h.button.attr("id", "btnDlHostH").class("sm").attr("type", "button").disabled(!hasFile).on("click", WirelessMessage.DownloadHeader({ target: "host" })).children("HOST .H"),
                h.button.attr("id", "btnDlDongleH").class("sm").attr("type", "button").disabled(!hasFile).on("click", WirelessMessage.DownloadHeader({ target: "dongle" })).children("DONGLE .H")
              )
            ),

            h.div.class("card").children(
              h.h2.children(
                h.span.children("02 // LIVE DUAL-LCD PREVIEW"),
                h.span
                  .attr("id", "gifSizeBadge")
                  .class("badge")
                  .children(
                    hasFile
                      ? `HOST:${Math.round((120 * 102 * usedF) / 1024)}KB | DONGLE:${Math.round((80 * 132 * usedF) / 1024)}KB`
                      : "STANDBY"
                  )
              ),
              h.div.class("preview-stage").children(
                h.div.class("lcd-bezel").children(
                  h.span.class("muted").style({ fontFamily: "var(--mono)" }).children("HOST ST7789 (240×240)"),
                  h.canvas
                    .attr("id", "cvsHostPreview")
                    .attr("width", "240")
                    .attr("height", "240")
                    .class("lcd-host-canvas")
                    .onMount(DrawHostCanvas(canvasArgs))
                ),
                h.div.class("lcd-bezel").children(
                  h.span.class("muted").style({ fontFamily: "var(--mono)" }).children("DONGLE ST7735 (80×160)"),
                  h.canvas
                    .attr("id", "cvsDonglePreview")
                    .attr("width", "80")
                    .attr("height", "160")
                    .class("lcd-dongle-canvas")
                    .onMount(DrawDongleCanvas(canvasArgs))
                )
              )
            )
          ),

          h.div.class("wireless-col").children(WirelessSerialPanel(h, { key: "serial", props: {} }))
        ),

        h.details.class("card").children(
          h.summary.children(
            h.span.children("WIRELESS HOTKEYS & POWER REFERENCE"),
            h.span.class("badge").children("EXPAND")
          ),
          h.table.class("hotkey-table").children(
            h.thead.children(h.tr.children(h.th.children("Shortcut"), h.th.children("Function"))),
            h.tbody.children(
              h.tr.children(h.td.children(h.code.children("Scroll Lock + 0")), h.td.children("Switch to ", h.strong.children("2.4GHz ESP-NOW"))),
              h.tr.children(h.td.children(h.code.children("Scroll Lock + 1 / 2 / 3")), h.td.children("Switch to ", h.strong.children("BLE Slot 1 / 2 / 3"))),
              h.tr.children(h.td.children(h.code.children("Scroll Lock + H")), h.td.children("Rotate ", h.strong.children("Host"), " LCD +90° (0/90/180/270°)")),
              h.tr.children(h.td.children(h.code.children("Scroll Lock + D")), h.td.children("Flip ", h.strong.children("Dongle"), " LCD 180° remotely")),
              h.tr.children(h.td.children(h.code.children("Scroll Lock + B")), h.td.children("Toggle Dongle ", h.strong.children("BIOS Boot Keyboard"), " mode (no CDC)")),
              h.tr.children(h.td.children(h.code.children("Scroll Lock + E")), h.td.children("Toggle ", h.strong.children("Eco Mode"), " (Host LCD + Moonlander RGB)")),
              h.tr.children(h.td.children(h.code.children("Scroll Lock + Backspace")), h.td.children(h.strong.children("Clear BLE Bonds"), " & re-advertise (BLE mode)")),
              h.tr.children(h.td.children(h.code.children("Auto-Eco Idle")), h.td.children("Sleeps LCD/RGB after timeout (NVS via Web Serial; wakes on input)")),
              h.tr.children(h.td.children(h.code.children("MENU button")), h.td.children("Cycle 2.4GHz → BLE 1 → BLE 2 → BLE 3"))
            )
          )
        )
      );
  },
});

export const WirelessTabCommandsLive = Layer.mergeAll(
  LoadGifFileCmd.layer,
  SyncGifConfigCmd.layer,
  DownloadGifHeaderCmd.layer
);
