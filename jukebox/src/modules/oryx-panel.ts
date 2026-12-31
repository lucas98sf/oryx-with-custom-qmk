// Effect + effect/ui Oryx layout & custom QMK CI build/DFU flash pipeline
import { Cause, Context, Data, Effect, Layer, Queue, Schema, Stream } from "effect";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlFiles } from "effect/ui/html";
import { MoonlanderHidService } from "./moonlander-hid";
import { WebUsbDfuService, type DfuEvent } from "./webusb-dfu";

export class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly status?: number;
  readonly message: string;
}> {}

interface GitHubRun {
  readonly run_number: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly updated_at: string;
  readonly html_url: string;
  readonly artifacts_url: string;
}

const WORKFLOW_URL =
  "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml";
const ACTIONS_PAGE_URL =
  "https://github.com/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml";
const CONFIG_H_URL =
  "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/contents/WAZaM/config.h";

function extractOryxHash(serial: string): string {
  const s = serial.trim();
  if (!s) return "";
  const slash = s.indexOf("/");
  return slash >= 0 ? s.slice(slash + 1) : s;
}

function parseQmkBuildNumber(fwLabel: string): number {
  const m = fwLabel.match(/#(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

function computeOryxBadge(syncedSerial: string): {
  readonly text: string;
  readonly cls: string;
  readonly title: string;
} {
  const hash = extractOryxHash(syncedSerial);
  if (hash) {
    return {
      text: `ORYX: ${hash}`,
      cls: "badge ok",
      title: `Last Oryx revision synced to main: ${syncedSerial}`,
    };
  }
  return {
    text: "ORYX: --",
    cls: "badge",
    title: "Oryx revision hash from WAZaM/config.h",
  };
}

function computeQmkBadge(
  lastRunNumber: number,
  lastRunStatus: string,
  latestSuccessRun: number,
  kbConnected: boolean,
  kbFwLabel: string
): { readonly text: string; readonly cls: string; readonly title: string } {
  const kbBuild = parseQmkBuildNumber(kbFwLabel);
  if (lastRunNumber <= 0) {
    if (kbConnected && kbBuild > 0) {
      return {
        text: `QMK: #${kbBuild}`,
        cls: "badge ok",
        title: `Keyboard firmware build #${kbBuild}`,
      };
    }
    return {
      text: "QMK: --",
      cls: "badge",
      title: "Latest QMK CI build",
    };
  }
  if (lastRunStatus !== "success") {
    return {
      text: `QMK: #${lastRunNumber}`,
      cls: "badge warn",
      title: `CI run #${lastRunNumber} (${lastRunStatus || "pending"})${kbConnected && kbBuild > 0 ? ` — keyboard on #${kbBuild}` : ""}`,
    };
  }
  const targetRun = latestSuccessRun || lastRunNumber;
  if (kbConnected && kbBuild > 0) {
    if (kbBuild >= targetRun) {
      return {
        text: `QMK: #${kbBuild} \u2713`,
        cls: "badge ok",
        title: `Keyboard firmware (#${kbBuild}) matches latest CI build (#${targetRun})`,
      };
    }
    return {
      text: `QMK: #${kbBuild} \u2192 #${targetRun}`,
      cls: "badge warn",
      title: `Keyboard is on #${kbBuild}; CI build #${targetRun} is ready to flash`,
    };
  }
  return {
    text: `QMK: #${lastRunNumber}`,
    cls: "badge ok",
    title: `Latest QMK CI build #${lastRunNumber} (connect WebHID to verify keyboard)`,
  };
}

function readInitialZoom(): number {
  try {
    const saved = localStorage.getItem("ml_oryx_zoom");
    if (saved) return Math.max(55, Math.min(100, parseInt(saved, 10) || 85));
  } catch {}
  return typeof window !== "undefined" && window.innerWidth >= 1600 ? 85 : 75;
}

function readInitialToken(): string {
  try {
    return localStorage.getItem("ml_gh_pat") || "";
  } catch {
    return "";
  }
}

function ghHeaders(token: string): Record<string, string> {
  const t = token.trim();
  const hdrs: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (t) hdrs.Authorization = `Bearer ${t}`;
  return hdrs;
}

async function extractFirstBinFromZip(zipBuffer: ArrayBuffer): Promise<{ name: string; buffer: ArrayBuffer }> {
  const bytes = new Uint8Array(zipBuffer);
  const view = new DataView(zipBuffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid artifact ZIP (missing EOCD)");
  const cdCount = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  for (let e = 0; e < cdCount; e++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOff = view.getUint32(ptr + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    if (name.toLowerCase().endsWith(".bin")) {
      const lNameLen = view.getUint16(localOff + 26, true);
      const lExtraLen = view.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = bytes.subarray(dataStart, dataStart + compSize);
      if (method === 0) return { name, buffer: comp.slice().buffer };
      if (method === 8 && typeof DecompressionStream !== "undefined") {
        const ds = new DecompressionStream("deflate-raw");
        const w = ds.writable.getWriter();
        void w.write(comp);
        void w.close();
        return { name, buffer: await new Response(ds.readable).arrayBuffer() };
      }
      throw new Error(`Unsupported ZIP compression method ${method}`);
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("No .bin file found inside artifact ZIP");
}

let skipAutoRebootUntilMs = 0;

function acquireDfuWithAutoReboot(
  dfu: WebUsbDfuService["Service"],
  hid: MoonlanderHidService["Service"],
  onStatus: (line: string) => void
): Effect.Effect<{ readonly device: USBDevice; readonly flashKb?: number }, GitHubApiError> {
  return Effect.gen(function* () {
    const fw = hid.getSnapshot();
    const flashKb = fw.flashKb || undefined;
    const existing = yield* dfu.findAuthorized();
    if (existing) {
      skipAutoRebootUntilMs = 0;
      onStatus("Using previously authorized STM32 DFU bootloader (VID 0x0483 / PID 0xDF11).");
      return { device: existing, flashKb };
    }
    const canAutoReboot = fw.connected && fw.protocolVer >= 6 && Date.now() >= skipAutoRebootUntilMs;
    if (canAutoReboot) {
      onStatus("REBOOTING MOONLANDER INTO STM32 DFU BOOTLOADER (NO PAPERCLIP)...");
      const acked = yield* hid.rebootToBootloader();
      if (!acked) {
        skipAutoRebootUntilMs = Date.now() + 25000;
        return yield* Effect.fail(
          new GitHubApiError({
            message:
              "Auto-DFU got no reply from a wired v6 Moonlander (WebHID may be attached to the Wireless Dongle). Click CONNECT WEB-HID to pick the wired USB-C Moonlander, or poke Reset once and click 2. FLASH KEYBOARD (DFU) again.",
          })
        );
      }
      const rebooted = yield* dfu.waitForAuthorized(3500);
      if (rebooted) {
        skipAutoRebootUntilMs = 0;
        return { device: rebooted, flashKb };
      }
      skipAutoRebootUntilMs = Date.now() + 25000;
      const picked = yield* dfu.requestDevice(onStatus).pipe(
        Effect.tap(() => Effect.sync(() => { skipAutoRebootUntilMs = 0; })),
        Effect.mapError((err) => {
          const isSecurity = err.cause instanceof DOMException && err.cause.name === "SecurityError";
          return new GitHubApiError({
            message: isSecurity
              ? "Moonlander is now in DFU bootloader mode — click 2. FLASH KEYBOARD (DFU) once more to authorize STM32 BOOTLOADER."
              : err.message,
          });
        })
      );
      return { device: picked, flashKb };
    }
    if (Date.now() < skipAutoRebootUntilMs) {
      skipAutoRebootUntilMs = 0;
      onStatus("Opening STM32 BOOTLOADER picker — select STM32 BOOTLOADER to start flashing.");
    } else if (fw.connected && fw.protocolVer < 6) {
      onStatus(`Keyboard is on Jukebox v${fw.protocolVer} (auto-DFU requires v6) — poke Reset pinhole once, then select STM32 BOOTLOADER.`);
    } else {
      onStatus("Requesting STM32 DFU bootloader — plug Moonlander directly via USB-C (not wireless) & connect WebHID (v6) for auto-reboot, or poke Reset.");
    }
    const picked = yield* dfu.requestDevice((line) => {
      if (fw.connected && fw.protocolVer < 6) return;
      if (!fw.connected) return;
      onStatus(line);
    }).pipe(Effect.mapError((err) => new GitHubApiError({ message: err.message })));
    return { device: picked, flashKb };
  });
}

// --- Schemas ---
const OryxProps = Schema.Struct({
  visible: Schema.Boolean,
});

const OryxModel = Schema.Struct({
  zoom: Schema.Number,
  syncedSerial: Schema.String,
  kbConnected: Schema.Boolean,
  kbFwLabel: Schema.String,
  oryxVer: Schema.String,
  oryxVerClass: Schema.String,
  oryxVerTitle: Schema.String,
  qmkRevText: Schema.String,
  qmkRevClass: Schema.String,
  qmkRevTitle: Schema.String,
  runBadgeText: Schema.String,
  runBadgeClass: Schema.String,
  runUrl: Schema.String,
  lastRunNumber: Schema.Number,
  lastRunStatus: Schema.String,
  latestSuccessRun: Schema.Number,
  statusText: Schema.String,
  ghToken: Schema.String,
  dfuProgressPct: Schema.Number,
  dfuVisible: Schema.Boolean,
  dfuBusy: Schema.Boolean,
  dispatchBusy: Schema.Boolean,
  polling: Schema.Boolean,
  pollBaselineRun: Schema.Number,
  pollAttempts: Schema.Number,
  iframeLoaded: Schema.Boolean,
  webUsbSupported: Schema.Boolean,
});

const OryxMessage = UiSchema.TaggedEnum({
  BecameVisible: {},
  HidSynced: { connected: Schema.Boolean, fwLabel: Schema.String },
  ZoomChanged: { value: Schema.String },
  TokenChanged: { value: Schema.String },
  ClickedRefresh: {},
  PollTick: {},
  RunsRefreshed: {
    syncedSerial: Schema.optional(Schema.String),
    runNumber: Schema.Number,
    latestSuccessRun: Schema.Number,
    status: Schema.String,
    conclusion: Schema.String,
    updatedAt: Schema.String,
    runUrl: Schema.String,
    found: Schema.Boolean,
  },
  RunsRefreshFailed: {},
  ClickedBuild: {},
  BuildDispatched: { statusText: Schema.String, baselineRun: Schema.Number, startPoll: Schema.Boolean },
  BuildDispatchFailed: { message: Schema.String },
  ClickedFlashCi: {},
  ClickedPickLocalBin: {},
  LocalBinPicked: { files: Schema.Array(Schema.instanceOf(File)) },
  ClickedDownloadKeymapp: {},
  DfuLog: { text: Schema.String },
  DfuProgress: { pct: Schema.Number, step: Schema.String },
  DfuCompleted: { text: Schema.String },
  DfuFailed: { prefix: Schema.String, message: Schema.String },
  StatusUpdated: { text: Schema.String },
});

// --- Commands ---
class SaveZoomCmd extends Command.Service<SaveZoomCmd>()("studio/OryxSaveZoom", {
  args: { zoom: Schema.Number },
}) {
  static readonly layer = this.toLayer(({ zoom }) =>
    Effect.sync(() => {
      try {
        localStorage.setItem("ml_oryx_zoom", String(zoom));
      } catch {}
    })
  );
}

class SaveTokenCmd extends Command.Service<SaveTokenCmd>()("studio/OryxSaveToken", {
  args: { token: Schema.String },
}) {
  static readonly layer = this.toLayer(({ token }) =>
    Effect.sync(() => {
      try {
        const v = token.trim();
        if (v) localStorage.setItem("ml_gh_pat", v);
        else localStorage.removeItem("ml_gh_pat");
      } catch {}
    })
  );
}

class RefreshOryxRunsCmd extends Command.Service<RefreshOryxRunsCmd>()("studio/RefreshOryxRuns", {
  args: { token: Schema.String },
  success: OryxMessage,
}) {
  static readonly layer = this.toLayer(({ token }) =>
    Effect.tryPromise({
      try: async () => {
        const hdrs = ghHeaders(token);
        let syncedSerial: string | undefined;
        try {
          const cRes = await fetch(CONFIG_H_URL, {
            headers: { ...hdrs, Accept: "application/vnd.github.raw+json" },
          });
          if (cRes.ok) {
            const cfgText = await cRes.text();
            const sm = cfgText.match(/#define\s+SERIAL_NUMBER\s+"([^"]+)"/);
            if (sm) syncedSerial = sm[1];
          }
        } catch {}

        const r = await fetch(`${WORKFLOW_URL}/runs?per_page=10`, { headers: hdrs });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = (await r.json()) as { workflow_runs?: GitHubRun[] };
        const runs = data.workflow_runs || [];
        const run = runs[0];
        const latestSuccess = runs.find((x) => x.status === "completed" && x.conclusion === "success");
        if (!run) {
          return OryxMessage.RunsRefreshed({
            syncedSerial,
            runNumber: 0,
            latestSuccessRun: 0,
            status: "",
            conclusion: "",
            updatedAt: "",
            runUrl: ACTIONS_PAGE_URL,
            found: false,
          });
        }
        return OryxMessage.RunsRefreshed({
          syncedSerial,
          runNumber: run.run_number,
          latestSuccessRun: latestSuccess ? latestSuccess.run_number : 0,
          status: run.status,
          conclusion: run.conclusion || "",
          updatedAt: run.updated_at,
          runUrl: run.html_url,
          found: true,
        });
      },
      catch: () => OryxMessage.RunsRefreshFailed(),
    }).pipe(Effect.match({ onSuccess: (m) => m, onFailure: (m) => m }))
  );
}

class TriggerOryxBuildCmd extends Command.Service<TriggerOryxBuildCmd>()("studio/TriggerOryxBuild", {
  args: { token: Schema.String, lastRunNumber: Schema.Number },
  success: OryxMessage,
}) {
  static readonly layer = this.toLayer(({ token, lastRunNumber }) =>
    Effect.tryPromise({
      try: async () => {
        if (typeof window !== "undefined" && !window.location.hostname.endsWith("github.io")) {
          try {
            const r = await fetch("/api/oryx/build", { method: "POST" });
            if (r.ok) {
              return OryxMessage.BuildDispatched({
                statusText: "WORKFLOW DISPATCHED VIA LOCAL GH CLI // WATCHING RUN STATUS...",
                baselineRun: lastRunNumber,
                startPoll: true,
              });
            }
          } catch {}
        }

        const t = token.trim();
        if (t) {
          const r = await fetch(`${WORKFLOW_URL}/dispatches`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${t}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              ref: "main",
              inputs: {
                layout_id: "WAZaM",
                layout_geometry: "moonlander/reva",
              },
            }),
          });
          if (r.ok) {
            return OryxMessage.BuildDispatched({
              statusText: "WORKFLOW DISPATCHED VIA GITHUB API // WATCHING RUN STATUS...",
              baselineRun: lastRunNumber,
              startPoll: true,
            });
          }
          let msg = "";
          try {
            const j = (await r.json()) as { message?: string };
            msg = j.message || "";
          } catch {
            try {
              msg = await r.text();
            } catch {}
          }
          return OryxMessage.BuildDispatchFailed({
            message: `DISPATCH ERROR (HTTP ${r.status}): ${msg || "Check PAT has actions:write permission."}`,
          });
        }

        if (typeof window !== "undefined") window.open(ACTIONS_PAGE_URL, "_blank", "noopener");
        return OryxMessage.BuildDispatched({
          statusText: "OPENED GITHUB ACTIONS PAGE — ADD A PAT (actions:write) UNDER ADVANCED OPTIONS FOR 1-CLICK DISPATCH.",
          baselineRun: lastRunNumber,
          startPoll: false,
        });
      },
      catch: (err) =>
        OryxMessage.BuildDispatchFailed({
          message: `DISPATCH ERROR: ${err instanceof Error ? err.message : String(err)}`,
        }),
    }).pipe(Effect.match({ onSuccess: (m) => m, onFailure: (m) => m }))
  );
}

class DownloadKeymappCmd extends Command.Service<DownloadKeymappCmd>()("studio/DownloadKeymapp", {
  args: { runUrl: Schema.String },
  success: OryxMessage,
}) {
  static readonly layer = this.toLayer(({ runUrl }) =>
    Effect.tryPromise({
      try: async () => {
        try {
          const r = await fetch("/api/oryx/download-latest", { method: "POST" });
          const j = (await r.json()) as { ok?: boolean; output?: string };
          if (r.ok && j.ok) return OryxMessage.StatusUpdated({ text: j.output || "DONE" });
          return OryxMessage.StatusUpdated({ text: "ERROR: " + (j.output || "Failed") });
        } catch {
          if (typeof window !== "undefined") window.open(runUrl || ACTIONS_PAGE_URL, "_blank", "noopener");
          return OryxMessage.StatusUpdated({
            text: "RUN jukebox\\jukebox.cmd LOCALLY FOR 1-CLICK DOWNLOAD + KEYMAPP LAUNCH.",
          });
        }
      },
      catch: (err) => OryxMessage.StatusUpdated({ text: `ERROR: ${err instanceof Error ? err.message : String(err)}` }),
    }).pipe(Effect.match({ onSuccess: (m) => m, onFailure: (m) => m }))
  );
}

function runDfuStreamToQueue(
  dfu: WebUsbDfuService["Service"],
  buf: ArrayBuffer,
  label: string,
  device: USBDevice,
  flashKb: number | undefined,
  queue: Queue.Enqueue<typeof OryxMessage.Type, Cause.Done>,
  prefix: string
): Effect.Effect<void> {
  Queue.offerUnsafe(queue, OryxMessage.DfuProgress({ pct: 0, step: `FLASHING ${label} VIA WEBUSB DFU...` }));
  return dfu.flashStream(buf, { device, flashKb }).pipe(
    Stream.runForEach((ev: DfuEvent) =>
      Effect.sync(() => {
        if (ev._tag === "Log") Queue.offerUnsafe(queue, OryxMessage.DfuLog({ text: ev.line }));
        else Queue.offerUnsafe(queue, OryxMessage.DfuProgress({ pct: ev.pct, step: `[DFU ${ev.pct}%] ${ev.step}` }));
      })
    ),
    Effect.match({
      onSuccess: () => {
        Queue.offerUnsafe(queue, OryxMessage.DfuCompleted({ text: "FLASH OK — Moonlander rebooted with Jukebox slots intact." }));
        Queue.endUnsafe(queue);
      },
      onFailure: (err) => {
        Queue.offerUnsafe(queue, OryxMessage.DfuFailed({ prefix, message: err.message }));
        Queue.endUnsafe(queue);
      },
    })
  );
}

class FlashCiDfuCmd extends Command.Service<FlashCiDfuCmd>()("studio/FlashCiDfu", {
  args: { token: Schema.String },
  success: OryxMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dfu = yield* WebUsbDfuService;
      const hid = yield* MoonlanderHidService;
      return ({ token }) =>
        Stream.callback<typeof OryxMessage.Type>((queue) =>
          Effect.gen(function* () {
            const onPages = typeof window !== "undefined" && window.location.hostname.endsWith("github.io");
            const t = token.trim();
            if (onPages && !t) {
              Queue.offerUnsafe(
                queue,
                OryxMessage.DfuFailed({
                  prefix: "CI DFU ERROR",
                  message: "Enter a GitHub PAT (actions:write) under Advanced Options to fetch & flash directly on GitHub Pages.",
                })
              );
              Queue.endUnsafe(queue);
              return;
            }
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                const { device, flashKb } = yield* acquireDfuWithAutoReboot(dfu, hid, (line) => {
                  Queue.offerUnsafe(queue, OryxMessage.DfuLog({ text: line }));
                });

                Queue.offerUnsafe(queue, OryxMessage.DfuLog({ text: "FETCHING LATEST CI FIRMWARE .BIN..." }));
                const downloaded = yield* Effect.tryPromise({
                  try: async () => {
                    if (!onPages) {
                      try {
                        const localRes = await fetch("/api/oryx/latest-bin");
                        if (localRes.ok) {
                          const buf = await localRes.arrayBuffer();
                          const fwName = localRes.headers.get("X-Firmware-Name") || "firmware.bin";
                          const runId = localRes.headers.get("X-Run-Id") || "";
                          return { buf, label: `${fwName}${runId ? ` (run #${runId})` : ""}` };
                        }
                      } catch {}
                    }
                    if (!t) {
                      throw new Error(
                        "Run jukebox\\jukebox.cmd locally, or enter a GitHub PAT (actions:write) under Advanced Options to fetch directly on GitHub Pages."
                      );
                    }
                    const hdrs = ghHeaders(t);
                    const runsRes = await fetch(`${WORKFLOW_URL}/runs?status=success&per_page=1`, { headers: hdrs });
                    if (!runsRes.ok) throw new Error(`GitHub runs API HTTP ${runsRes.status}`);
                    const runsJson = (await runsRes.json()) as { workflow_runs?: GitHubRun[] };
                    const run = runsJson.workflow_runs?.[0];
                    if (!run) throw new Error("No successful workflow run found");

                    const artRes = await fetch(run.artifacts_url, { headers: hdrs });
                    if (!artRes.ok) throw new Error(`GitHub artifacts API HTTP ${artRes.status}`);
                    const artJson = (await artRes.json()) as {
                      artifacts?: Array<{ name: string; archive_download_url: string }>;
                    };
                    const art = artJson.artifacts?.[0];
                    if (!art) throw new Error(`No artifact found for run #${run.run_number}`);

                    Queue.offerUnsafe(
                      queue,
                      OryxMessage.DfuLog({ text: `DOWNLOADING ${art.name} (RUN #${run.run_number})...` })
                    );
                    const zipRes = await fetch(art.archive_download_url, { headers: hdrs });
                    if (!zipRes.ok) throw new Error(`Artifact download HTTP ${zipRes.status}`);
                    const extracted = await extractFirstBinFromZip(await zipRes.arrayBuffer());
                    return { buf: extracted.buffer, label: `${extracted.name} (run #${run.run_number})` };
                  },
                  catch: (err) => new GitHubApiError({ message: err instanceof Error ? err.message : String(err) }),
                });

                yield* runDfuStreamToQueue(dfu, downloaded.buf, downloaded.label, device, flashKb, queue, "CI DFU ERROR");
              }).pipe(
                Effect.catch((err: GitHubApiError) =>
                  Effect.sync(() => {
                    Queue.offerUnsafe(queue, OryxMessage.DfuFailed({ prefix: "CI DFU ERROR", message: err.message }));
                    Queue.endUnsafe(queue);
                  })
                )
              )
            );
          })
        );
    })
  );
}

class FlashLocalBinCmd extends Command.Service<FlashLocalBinCmd>()("studio/FlashLocalBin", {
  args: { file: Schema.instanceOf(File) },
  success: OryxMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dfu = yield* WebUsbDfuService;
      const hid = yield* MoonlanderHidService;
      return ({ file }) =>
        Stream.callback<typeof OryxMessage.Type>((queue) =>
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                const buf = yield* Effect.tryPromise({
                  try: () => file.arrayBuffer(),
                  catch: (err) => new GitHubApiError({ message: err instanceof Error ? err.message : "Failed to read .bin file" }),
                });
                const { device, flashKb } = yield* acquireDfuWithAutoReboot(dfu, hid, (line) => {
                  Queue.offerUnsafe(queue, OryxMessage.DfuLog({ text: line }));
                });
                yield* runDfuStreamToQueue(dfu, buf, file.name, device, flashKb, queue, "DFU ERROR");
              }).pipe(
                Effect.catch((err: GitHubApiError) =>
                  Effect.sync(() => {
                    Queue.offerUnsafe(queue, OryxMessage.DfuFailed({ prefix: "DFU ERROR", message: err.message }));
                    Queue.endUnsafe(queue);
                  })
                )
              )
            );
          })
        );
    })
  );
}

class OryxHidSub extends Context.Service<
  OryxHidSub,
  { readonly stream: Stream.Stream<{ readonly connected: boolean; readonly fwLabel: string }> }
>()("studio/OryxHidSub") {}

const OryxHidSubLive = Layer.effect(
  OryxHidSub,
  Effect.gen(function* () {
    const hid = yield* MoonlanderHidService;
    return {
      stream: hid.stateStream.pipe(
        Stream.map((s) => ({ connected: s.connected, fwLabel: s.fwLabel }))
      ),
    };
  })
);

// --- Component ---
export const OryxTab = Html.component({
  name: "OryxTab",
  props: OryxProps,
  model: OryxModel,
  message: OryxMessage,
}).make({
  init: () => ({
    zoom: readInitialZoom(),
    syncedSerial: "",
    kbConnected: false,
    kbFwLabel: "",
    oryxVer: "ORYX: --",
    oryxVerClass: "badge",
    oryxVerTitle: "Oryx revision hash from WAZaM/config.h",
    qmkRevText: "QMK: --",
    qmkRevClass: "badge",
    qmkRevTitle: "Latest QMK CI build",
    runBadgeText: "CHECKING...",
    runBadgeClass: "badge",
    runUrl: ACTIONS_PAGE_URL,
    lastRunNumber: 0,
    lastRunStatus: "",
    latestSuccessRun: 0,
    statusText: "Edit in Oryx below, save/compile, then run 1. Build Firmware → 2. Flash Keyboard (DFU) preserving Jukebox slots.",
    ghToken: readInitialToken(),
    dfuProgressPct: 0,
    dfuVisible: false,
    dfuBusy: false,
    dispatchBusy: false,
    polling: false,
    pollBaselineRun: 0,
    pollAttempts: 0,
    iframeLoaded: false,
    webUsbSupported: typeof navigator !== "undefined" && Boolean(navigator.usb),
  }),

  subscriptions: ({ model, props }) => [
    Subscription.make("oryx-hid", [], () =>
      Stream.unwrap(
        Effect.map(OryxHidSub, (s) =>
          s.stream.pipe(Stream.map(({ connected, fwLabel }) => OryxMessage.HidSynced({ connected, fwLabel })))
        )
      )
    ),
    props.visible &&
      !model.iframeLoaded &&
      Subscription.make("oryx-activate", Stream.make(OryxMessage.BecameVisible())),
    model.polling &&
      Subscription.make("oryx-poll", Stream.tick("8 seconds").pipe(Stream.as(OryxMessage.PollTick()))),
  ],

  update: ($, message) =>
    OryxMessage.match(message, {
      BecameVisible: () =>
        $.set({ ...$.model, iframeLoaded: true }).run(RefreshOryxRunsCmd.make({ token: $.model.ghToken })),
      HidSynced: ({ connected, fwLabel }) => {
        const qmk = computeQmkBadge(
          $.model.lastRunNumber,
          $.model.lastRunStatus,
          $.model.latestSuccessRun,
          connected,
          fwLabel
        );
        return {
          ...$.model,
          kbConnected: connected,
          kbFwLabel: fwLabel,
          qmkRevText: qmk.text,
          qmkRevClass: qmk.cls,
          qmkRevTitle: qmk.title,
        };
      },
      ZoomChanged: ({ value }) => {
        const clamped = Math.max(55, Math.min(100, parseInt(value, 10) || 85));
        return $.set({ ...$.model, zoom: clamped }).run(SaveZoomCmd.make({ zoom: clamped }));
      },
      TokenChanged: ({ value }) =>
        $.set({ ...$.model, ghToken: value }).run(SaveTokenCmd.make({ token: value })),
      ClickedRefresh: () =>
        $.set({ ...$.model, runBadgeText: "CHECKING..." }).run(RefreshOryxRunsCmd.make({ token: $.model.ghToken })),
      PollTick: () => {
        const attempts = $.model.pollAttempts + 1;
        if (attempts >= 40) return { ...$.model, polling: false, pollAttempts: 0 };
        return $.set({ ...$.model, pollAttempts: attempts }).run(RefreshOryxRunsCmd.make({ token: $.model.ghToken }));
      },
      RunsRefreshed: ({ syncedSerial, runNumber, latestSuccessRun, status, conclusion, updatedAt, runUrl, found }) => {
        const nextSerial = syncedSerial ?? $.model.syncedSerial;
        const nextSuccess = latestSuccessRun || $.model.latestSuccessRun;
        const oryxBadge = computeOryxBadge(nextSerial);
        if (!found) {
          const qmk = computeQmkBadge(0, "", nextSuccess, $.model.kbConnected, $.model.kbFwLabel);
          return {
            ...$.model,
            syncedSerial: nextSerial,
            latestSuccessRun: nextSuccess,
            oryxVer: oryxBadge.text,
            oryxVerClass: oryxBadge.cls,
            oryxVerTitle: oryxBadge.title,
            qmkRevText: qmk.text,
            qmkRevClass: qmk.cls,
            qmkRevTitle: qmk.title,
            runBadgeText: "NO RUNS",
          };
        }
        const st = status === "completed" ? conclusion || "done" : status;
        const qmk = computeQmkBadge(runNumber, st, nextSuccess, $.model.kbConnected, $.model.kbFwLabel);
        const statusText =
          status === "completed" && conclusion === "success"
            ? `RUN #${runNumber} [SUCCESS] — READY TO FLASH (2. FLASH KEYBOARD (DFU)).`
            : `RUN #${runNumber} [${st.toUpperCase()}] — UPDATED ${new Date(updatedAt).toLocaleString()}.`;
        const isNewCompleted =
          $.model.polling &&
          runNumber > $.model.pollBaselineRun &&
          status === "completed";
        const isInitialCompleted =
          $.model.polling &&
          $.model.pollBaselineRun === 0 &&
          status === "completed" &&
          $.model.pollAttempts > 2;
        return {
          ...$.model,
          syncedSerial: nextSerial,
          latestSuccessRun: nextSuccess,
          oryxVer: oryxBadge.text,
          oryxVerClass: oryxBadge.cls,
          oryxVerTitle: oryxBadge.title,
          qmkRevText: qmk.text,
          qmkRevClass: qmk.cls,
          qmkRevTitle: qmk.title,
          runBadgeText: `BUILD: ${st.toUpperCase()}`,
          runBadgeClass: `badge ${st === "success" ? "ok" : st === "failure" ? "warn" : ""}`,
          runUrl,
          lastRunNumber: Math.max($.model.lastRunNumber, runNumber),
          lastRunStatus: st,
          statusText,
          polling: isNewCompleted || isInitialCompleted ? false : $.model.polling,
          pollAttempts: isNewCompleted || isInitialCompleted ? 0 : $.model.pollAttempts,
        };
      },
      RunsRefreshFailed: () => ({ ...$.model, runBadgeText: "STATUS OFFLINE" }),
      ClickedBuild: () =>
        $.set({ ...$.model, dispatchBusy: true, statusText: "DISPATCHING GITHUB ACTIONS WORKFLOW..." }).run(
          TriggerOryxBuildCmd.make({ token: $.model.ghToken, lastRunNumber: $.model.lastRunNumber })
        ),
      BuildDispatched: ({ statusText, baselineRun, startPoll }) => ({
        ...$.model,
        dispatchBusy: false,
        statusText,
        polling: startPoll,
        pollBaselineRun: baselineRun,
        pollAttempts: 0,
      }),
      BuildDispatchFailed: ({ message: msg }) => ({
        ...$.model,
        dispatchBusy: false,
        statusText: msg,
      }),
      ClickedFlashCi: () =>
        $.set({ ...$.model, dfuBusy: true, dfuVisible: true, dfuProgressPct: 0 }).run(
          FlashCiDfuCmd.make({ token: $.model.ghToken })
        ),
      ClickedPickLocalBin: () =>
        $.run(
          HtmlFiles.pick(({ files }) => OryxMessage.LocalBinPicked({ files }), {
            accept: [".bin"],
          })
        ),
      LocalBinPicked: ({ files }) => {
        const file = files[0];
        if (!file) return $.model;
        return $.set({ ...$.model, dfuBusy: true, dfuVisible: true, dfuProgressPct: 0 }).run(
          FlashLocalBinCmd.make({ file })
        );
      },
      ClickedDownloadKeymapp: () =>
        $.set({ ...$.model, statusText: "DOWNLOADING LATEST .BIN ARTIFACT & LAUNCHING KEYMAPP..." }).run(
          DownloadKeymappCmd.make({ runUrl: $.model.runUrl })
        ),
      DfuLog: ({ text }) => ({ ...$.model, statusText: text }),
      DfuProgress: ({ pct, step }) => ({ ...$.model, dfuVisible: true, dfuProgressPct: pct, statusText: step }),
      DfuCompleted: ({ text }) => ({ ...$.model, dfuBusy: false, dfuProgressPct: 100, statusText: text }),
      DfuFailed: ({ prefix, message: msg }) => ({ ...$.model, dfuBusy: false, statusText: `${prefix}: ${msg}` }),
      StatusUpdated: ({ text }) => ({ ...$.model, statusText: text }),
    }),

  view: (h, model) =>
    h.div
      .attr("id", "tabOryx")
      .style({ display: h.props.visible ? "grid" : "none", gap: "14px" })
      .children(
        h.div.class("card").children(
          h.h2.children(
            h.span.children("01 // ORYX LAYOUT (", h.code.children("WAZaM"), ") & CUSTOM QMK PIPELINE"),
            h.div.class("btn-row").children(
              h.span
                .attr("id", "oryxRevBadge")
                .class(model.oryxVerClass)
                .attr("title", model.oryxVerTitle)
                .children(model.oryxVer),
              h.span
                .attr("id", "qmkRevBadge")
                .class(model.qmkRevClass)
                .attr("title", model.qmkRevTitle)
                .children(model.qmkRevText),
              h.span.attr("id", "oryxRunBadge").class(model.runBadgeClass).children(model.runBadgeText)
            )
          ),
          h.div.class("btn-row").children(
            h.button.attr("id", "btnTriggerOryxBuild").class("primary").attr("type", "button").disabled(model.dispatchBusy).on("click", OryxMessage.ClickedBuild()).children("1. BUILD FIRMWARE"),
            h.button
              .attr("id", "btnFetchAndFlashDfu")
              .class("green")
              .attr("type", "button")
              .disabled(model.dfuBusy || !model.webUsbSupported)
              .attr("title", model.webUsbSupported ? "" : "WebUSB requires Chrome or Edge")
              .on("click", OryxMessage.ClickedFlashCi())
              .children("2. FLASH KEYBOARD (DFU)"),
            h.button.attr("id", "btnRefreshOryxRuns").class("sm").attr("type", "button").on("click", OryxMessage.ClickedRefresh()).children("REFRESH"),
            h.label.style({ marginLeft: "auto", display: "flex", alignItems: "center", gap: "6px", fontSize: "0.74rem", fontFamily: "var(--mono)", color: "var(--muted)" }).children(
              "ZOOM ",
              h.span.attr("id", "lblOryxZoom").style({ color: "var(--accent-2)", fontWeight: "700" }).children(`${model.zoom}%`),
              h.input
                .attr("id", "rngOryxZoom")
                .attr("type", "range")
                .attr("min", "55")
                .attr("max", "100")
                .attr("step", "5")
                .value(String(model.zoom))
                .on("input", ({ value }) => OryxMessage.ZoomChanged({ value }))
                .style({ width: "100px" })
            )
          ),
          h.details.style({ marginTop: "4px" }).children(
            h.summary.style({ fontSize: "0.74rem", fontFamily: "var(--mono)", color: "var(--muted)", cursor: "pointer" }).children("ADVANCED / MANUAL OPTIONS"),
            h.div.class("btn-row").style({ marginTop: "8px" }).children(
              h.button
                .attr("id", "btnFlashDfuFile")
                .class("amber sm")
                .attr("type", "button")
                .disabled(model.dfuBusy || !model.webUsbSupported)
                .on("click", OryxMessage.ClickedPickLocalBin())
                .children("FLASH LOCAL .BIN"),
              h.button.attr("id", "btnDownloadAndKeymapp").class("sm").attr("type", "button").on("click", OryxMessage.ClickedDownloadKeymapp()).children("DOWNLOAD & OPEN KEYMAPP"),
              h.a.attr("id", "lnkOryxActions").attr("href", model.runUrl).attr("target", "_blank").attr("rel", "noopener").style({ textDecoration: "none" }).children(
                h.button.class("sm").attr("type", "button").children("GITHUB ACTIONS")
              ),
              h.a.attr("href", "https://configure.zsa.io/moonlander/layouts/WAZaM/latest").attr("target", "_blank").attr("rel", "noopener").style({ textDecoration: "none" }).children(
                h.button.class("sm").attr("type", "button").children("OPEN ORYX TAB")
              )
            ),
            h.label.class("ctrl").style({ marginTop: "8px", maxWidth: "420px" }).children(
              h.span.children("GitHub PAT (actions:write) for 1-click Build + Flash on Pages"),
              h.input
                .attr("id", "txtGhToken")
                .attr("type", "text")
                .attr("placeholder", "github_pat_... (stored in localStorage)")
                .attr("autocomplete", "off")
                .value(model.ghToken)
                .on("input", ({ value }) => OryxMessage.TokenChanged({ value }))
            )
          ),
          h.div.attr("id", "dfuProgressWrap").class("progress-wrap").style({ display: model.dfuVisible ? "block" : "none" }).children(
            h.div.attr("id", "dfuProgressBar").class("progress-bar").style({ width: `${model.dfuProgressPct}%` })
          ),
          h.div.attr("id", "oryxBuildStatus").class("muted").style({ fontFamily: "var(--mono)" }).children(model.statusText),
          h.div.attr("id", "oryxFrameWrap").class("oryx-frame-wrap").style({ "--oryx-zoom": String(model.zoom / 100) }).children(
            h.iframe
              .attr("id", "oryxIframe")
              .attr("title", "ZSA Oryx Layout WAZaM")
              .attr("allow", "hid; usb; clipboard-read; clipboard-write")
              .attr("src", model.iframeLoaded ? "https://configure.zsa.io/moonlander/layouts/WAZaM/latest" : "about:blank")
          )
        )
      ),
});

export const OryxTabCommandsLive = Layer.mergeAll(
  SaveZoomCmd.layer,
  SaveTokenCmd.layer,
  RefreshOryxRunsCmd.layer,
  TriggerOryxBuildCmd.layer,
  DownloadKeymappCmd.layer,
  FlashCiDfuCmd.layer,
  FlashLocalBinCmd.layer,
  OryxHidSubLive
);
