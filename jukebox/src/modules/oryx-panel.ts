import {
  findAuthorizedDfuDevice,
  flashBinViaWebUsb,
  isWebUsbSupported,
  requestDfuDevice,
  waitForAuthorizedDfuDevice,
} from "./webusb-dfu";

export interface OryxPanelDeps {
  getFirmwareInfo(): { connected: boolean; protocolVer: number; flashKb: number };
  rebootToBootloader(): Promise<boolean>;
}

export interface OryxPanelHandle {
  onActivate(): void;
}

interface GitHubRun {
  run_number: number;
  status: string;
  conclusion: string | null;
  updated_at: string;
  html_url: string;
  artifacts_url: string;
}

export function initOryxPanel(deps?: OryxPanelDeps): OryxPanelHandle {
  const oryxIframe = document.getElementById("oryxIframe") as HTMLIFrameElement;
  const oryxRevBadge = document.getElementById("oryxRevBadge") as HTMLElement;
  const qmkRevBadge = document.getElementById("qmkRevBadge") as HTMLElement;
  const oryxRunBadge = document.getElementById("oryxRunBadge") as HTMLElement;
  const oryxBuildStatus = document.getElementById("oryxBuildStatus") as HTMLElement;
  const btnTriggerOryxBuild = document.getElementById("btnTriggerOryxBuild") as HTMLButtonElement;
  const btnDownloadAndKeymapp = document.getElementById("btnDownloadAndKeymapp") as HTMLButtonElement;
  const btnFetchAndFlashDfu = document.getElementById("btnFetchAndFlashDfu") as HTMLButtonElement | null;
  const txtGhToken = document.getElementById("txtGhToken") as HTMLInputElement | null;
  const btnFlashDfuFile = document.getElementById("btnFlashDfuFile") as HTMLButtonElement | null;
  const dfuFileInput = document.getElementById("dfuFileInput") as HTMLInputElement | null;
  const dfuProgressWrap = document.getElementById("dfuProgressWrap") as HTMLElement | null;
  const dfuProgressBar = document.getElementById("dfuProgressBar") as HTMLElement | null;
  const btnRefreshOryxRuns = document.getElementById("btnRefreshOryxRuns") as HTMLButtonElement;
  const lnkOryxActions = document.getElementById("lnkOryxActions") as HTMLAnchorElement;
  const oryxFrameWrap = document.getElementById("oryxFrameWrap") as HTMLElement;
  const rngOryxZoom = document.getElementById("rngOryxZoom") as HTMLInputElement;
  const lblOryxZoom = document.getElementById("lblOryxZoom") as HTMLElement;

  function applyZoom(pct: string | number): void {
    const clamped = Math.max(55, Math.min(100, parseInt(String(pct), 10) || 85));
    oryxFrameWrap.style.setProperty("--oryx-zoom", String(clamped / 100));
    rngOryxZoom.value = String(clamped);
    lblOryxZoom.textContent = `${clamped}%`;
    localStorage.setItem("ml_oryx_zoom", String(clamped));
  }

  const defaultZoom = window.innerWidth >= 1600 ? "85" : "75";
  applyZoom(localStorage.getItem("ml_oryx_zoom") || defaultZoom);
  rngOryxZoom.addEventListener("input", () => applyZoom(rngOryxZoom.value));

  let lastSeenRunNumber = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  function getGhToken(): string {
    return (txtGhToken?.value || localStorage.getItem("ml_gh_pat") || "").trim();
  }

  function getGhHeaders(): Record<string, string> {
    const token = getGhToken();
    const hdrs: Record<string, string> = { Accept: "application/vnd.github+json" };
    if (token) hdrs.Authorization = `Bearer ${token}`;
    return hdrs;
  }

  function stopRunPoll(): void {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  async function refreshRepoVersions(): Promise<void> {
    try {
      const res = await fetch(
        "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/commits?sha=oryx&per_page=1",
        { headers: getGhHeaders() }
      );
      if (res.ok) {
        const link = res.headers.get("Link") || "";
        const m = link.match(/page=(\d+)>;\s*rel="last"/);
        const commits = m ? parseInt(m[1], 10) : 1;
        const oryxVer = commits + 33;
        oryxRevBadge.textContent = `ORYX: v${oryxVer}`;
        oryxRevBadge.className = "badge ok";
      }
    } catch {
      // Keep previous badge if offline
    }
  }

  async function refreshOryxRuns(): Promise<GitHubRun | null> {
    void refreshRepoVersions();
    oryxRunBadge.textContent = "CHECKING...";
    try {
      const r = await fetch(
        "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml/runs?per_page=1",
        { headers: getGhHeaders() }
      );
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = (await r.json()) as { workflow_runs?: GitHubRun[] };
      const run = data.workflow_runs?.[0];
      if (!run) {
        oryxRunBadge.textContent = "NO RUNS";
        return null;
      }
      lastSeenRunNumber = Math.max(lastSeenRunNumber, run.run_number);
      const st = run.status === "completed" ? (run.conclusion || "done") : run.status;
      qmkRevBadge.textContent = `QMK: #${run.run_number}`;
      qmkRevBadge.className = "badge " + (st === "success" ? "ok" : "warn");
      oryxRunBadge.textContent = `BUILD: ${st.toUpperCase()}`;
      oryxRunBadge.className = "badge " + (st === "success" ? "ok" : (st === "failure" ? "warn" : ""));
      lnkOryxActions.href = run.html_url;
      if (run.status === "completed" && run.conclusion === "success") {
        oryxBuildStatus.innerHTML = `RUN <code>#${run.run_number}</code> [SUCCESS] — READY TO FLASH (2. FLASH KEYBOARD (DFU)).`;
      } else {
        oryxBuildStatus.innerHTML = `RUN <code>#${run.run_number}</code> [${st.toUpperCase()}] — UPDATED ${new Date(run.updated_at).toLocaleString()}.`;
      }
      return run;
    } catch {
      oryxRunBadge.textContent = "STATUS OFFLINE";
      return null;
    }
  }

  function startRunPoll(previousRunNumber = 0): void {
    stopRunPoll();
    let attempts = 0;
    const tick = async () => {
      attempts++;
      const run = await refreshOryxRuns();
      const isNewRun = run !== null && run.run_number > previousRunNumber;
      const isActive = run !== null && run.status !== "completed";
      if ((isNewRun && !isActive) || (previousRunNumber === 0 && run !== null && !isActive && attempts > 2)) {
        stopRunPoll();
        return;
      }
      if (attempts < 40) {
        pollTimer = setTimeout(() => void tick(), 8000);
      } else {
        stopRunPoll();
      }
    };
    pollTimer = setTimeout(() => void tick(), 3000);
  }

  btnTriggerOryxBuild.addEventListener("click", async () => {
    btnTriggerOryxBuild.disabled = true;
    oryxBuildStatus.textContent = "DISPATCHING GITHUB ACTIONS WORKFLOW...";
    try {
      if (!window.location.hostname.endsWith("github.io")) {
        try {
          const r = await fetch("/api/oryx/build", { method: "POST" });
          if (r.ok) {
            oryxBuildStatus.textContent = "WORKFLOW DISPATCHED VIA LOCAL GH CLI // WATCHING RUN STATUS...";
            startRunPoll(lastSeenRunNumber);
            btnTriggerOryxBuild.disabled = false;
            return;
          }
        } catch {}
      }

      const token = getGhToken();
      if (token) {
        const prevRun = lastSeenRunNumber;
        const r = await fetch(
          "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml/dispatches",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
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
          }
        );
        if (r.ok) {
          oryxBuildStatus.textContent = "WORKFLOW DISPATCHED VIA GITHUB API // WATCHING RUN STATUS...";
          startRunPoll(prevRun);
        } else {
          let msg = "";
          try {
            const j = (await r.json()) as { message?: string };
            msg = j.message || "";
          } catch {
            try { msg = await r.text(); } catch {}
          }
          oryxBuildStatus.textContent = `DISPATCH ERROR (HTTP ${r.status}): ${msg || "Check PAT has actions:write permission."}`;
        }
        return;
      }

      window.open("https://github.com/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml", "_blank", "noopener");
      oryxBuildStatus.textContent = "OPENED GITHUB ACTIONS PAGE — ADD A PAT (actions:write) UNDER ADVANCED OPTIONS FOR 1-CLICK DISPATCH.";
    } finally {
      btnTriggerOryxBuild.disabled = false;
    }
  });

  btnRefreshOryxRuns.addEventListener("click", () => void refreshOryxRuns());

  btnDownloadAndKeymapp.addEventListener("click", async () => {
    btnDownloadAndKeymapp.disabled = true;
    oryxBuildStatus.textContent = "DOWNLOADING LATEST .BIN ARTIFACT & LAUNCHING KEYMAPP...";
    try {
      const r = await fetch("/api/oryx/download-latest", { method: "POST" });
      const j = (await r.json()) as { ok?: boolean; output?: string };
      if (r.ok && j.ok) {
        oryxBuildStatus.textContent = j.output || "DONE";
        btnDownloadAndKeymapp.disabled = false;
        return;
      }
      oryxBuildStatus.textContent = "ERROR: " + (j.output || "Failed");
    } catch {
      window.open(lnkOryxActions.href || "https://github.com/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml", "_blank", "noopener");
      oryxBuildStatus.textContent = "RUN jukebox\\jukebox.cmd LOCALLY FOR 1-CLICK DOWNLOAD + KEYMAPP LAUNCH.";
    }
    btnDownloadAndKeymapp.disabled = false;
  });

  if (txtGhToken) {
    txtGhToken.value = localStorage.getItem("ml_gh_pat") || "";
    txtGhToken.addEventListener("change", () => {
      const v = txtGhToken.value.trim();
      if (v) localStorage.setItem("ml_gh_pat", v);
      else localStorage.removeItem("ml_gh_pat");
    });
  }

  async function extractFirstBinFromZip(zipBuffer: ArrayBuffer): Promise<{ name: string; buffer: ArrayBuffer }> {
    const bytes = new Uint8Array(zipBuffer);
    const view = new DataView(zipBuffer);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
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
        if (method === 0) {
          return { name, buffer: comp.slice().buffer };
        }
        if (method === 8 && typeof DecompressionStream !== "undefined") {
          const ds = new DecompressionStream("deflate-raw");
          const w = ds.writable.getWriter();
          void w.write(comp);
          void w.close();
          const out = await new Response(ds.readable).arrayBuffer();
          return { name, buffer: out };
        }
        throw new Error(`Unsupported ZIP compression method ${method}`);
      }
      ptr += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error("No .bin file found inside artifact ZIP");
  }

  async function acquireDfuDeviceWithAutoReboot(): Promise<{ device: USBDevice; flashKb?: number }> {
    const fw = deps?.getFirmwareInfo();
    const flashKb = fw?.flashKb || undefined;
    const existing = await findAuthorizedDfuDevice();
    if (existing) {
      oryxBuildStatus.textContent = "Using previously authorized STM32 DFU bootloader (VID 0x0483 / PID 0xDF11).";
      return { device: existing, flashKb };
    }
    if (fw?.connected && fw.protocolVer >= 6 && deps) {
      oryxBuildStatus.textContent = "REBOOTING MOONLANDER INTO STM32 DFU BOOTLOADER (NO PAPERCLIP)...";
      await deps.rebootToBootloader();
      const rebooted = await waitForAuthorizedDfuDevice(2400);
      if (rebooted) {
        return { device: rebooted, flashKb };
      }
      try {
        const picked = await requestDfuDevice((line) => {
          oryxBuildStatus.textContent = line;
        });
        return { device: picked, flashKb };
      } catch (err) {
        if (err instanceof DOMException && err.name === "SecurityError") {
          throw new Error(
            "Moonlander is now in DFU bootloader mode — click 2. FLASH KEYBOARD (DFU) once more to authorize STM32 BOOTLOADER."
          );
        }
        throw err;
      }
    }
    if (fw?.connected && fw.protocolVer < 6) {
      oryxBuildStatus.textContent = `Keyboard is on Jukebox v${fw.protocolVer} (auto-DFU requires v6) — poke Reset pinhole once, then select STM32 BOOTLOADER.`;
    }
    const picked = await requestDfuDevice((line) => {
      if (!(fw?.connected && fw.protocolVer < 6)) {
        oryxBuildStatus.textContent = line;
      }
    });
    return { device: picked, flashKb };
  }

  async function flashBufferWithProgress(
    buf: ArrayBuffer,
    label: string,
    device?: USBDevice,
    flashKb?: number
  ): Promise<void> {
    if (dfuProgressWrap) dfuProgressWrap.style.display = "block";
    if (dfuProgressBar) dfuProgressBar.style.width = "0%";
    oryxBuildStatus.textContent = `FLASHING ${label} VIA WEBUSB DFU...`;
    await flashBinViaWebUsb(buf, {
      device,
      flashKb,
      onProgress(pct, step) {
        if (dfuProgressBar) dfuProgressBar.style.width = `${pct}%`;
        oryxBuildStatus.textContent = `[DFU ${pct}%] ${step}`;
      },
      onLog(line) {
        oryxBuildStatus.textContent = line;
      },
    });
  }

  if (btnFetchAndFlashDfu) {
    if (!isWebUsbSupported()) {
      btnFetchAndFlashDfu.disabled = true;
      btnFetchAndFlashDfu.title = "WebUSB requires Chrome or Edge";
    }
    btnFetchAndFlashDfu.addEventListener("click", async () => {
      btnFetchAndFlashDfu.disabled = true;
      try {
        const token = getGhToken();
        if (window.location.hostname.endsWith("github.io") && !token) {
          throw new Error("Enter a GitHub PAT (actions:write) under Advanced Options to fetch & flash directly on GitHub Pages.");
        }

        const { device: dfuDevice, flashKb } = await acquireDfuDeviceWithAutoReboot();

        oryxBuildStatus.textContent = "FETCHING LATEST CI FIRMWARE .BIN...";
        let binBuf: ArrayBuffer | null = null;
        let label = "firmware.bin";
        if (!window.location.hostname.endsWith("github.io")) {
          try {
            const localRes = await fetch("/api/oryx/latest-bin");
            if (localRes.ok) {
              binBuf = await localRes.arrayBuffer();
              const fwName = localRes.headers.get("X-Firmware-Name") || "firmware.bin";
              const runId = localRes.headers.get("X-Run-Id") || "";
              label = `${fwName}${runId ? ` (run #${runId})` : ""}`;
            }
          } catch {}
        }

        if (!binBuf) {
          if (!token) {
            throw new Error("Run jukebox\\jukebox.cmd locally, or enter a GitHub PAT (actions:write) under Advanced Options to fetch directly on GitHub Pages.");
          }
          const hdrs = getGhHeaders();
          const runsRes = await fetch(
            "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml/runs?status=success&per_page=1",
            { headers: hdrs }
          );
          if (!runsRes.ok) throw new Error(`GitHub runs API HTTP ${runsRes.status}`);
          const runsJson = (await runsRes.json()) as { workflow_runs?: GitHubRun[] };
          const run = runsJson.workflow_runs?.[0];
          if (!run) throw new Error("No successful workflow run found");

          const artRes = await fetch(run.artifacts_url, { headers: hdrs });
          if (!artRes.ok) throw new Error(`GitHub artifacts API HTTP ${artRes.status}`);
          const artJson = (await artRes.json()) as { artifacts?: Array<{ name: string; archive_download_url: string }> };
          const art = artJson.artifacts?.[0];
          if (!art) throw new Error(`No artifact found for run #${run.run_number}`);

          oryxBuildStatus.textContent = `DOWNLOADING ${art.name} (RUN #${run.run_number})...`;
          const zipRes = await fetch(art.archive_download_url, { headers: hdrs });
          if (!zipRes.ok) throw new Error(`Artifact download HTTP ${zipRes.status}`);
          const extracted = await extractFirstBinFromZip(await zipRes.arrayBuffer());
          binBuf = extracted.buffer;
          label = `${extracted.name} (run #${run.run_number})`;
        }

        await flashBufferWithProgress(binBuf, label, dfuDevice, flashKb);
      } catch (err) {
        oryxBuildStatus.textContent = "CI DFU ERROR: " + (err instanceof Error ? err.message : String(err));
      } finally {
        btnFetchAndFlashDfu.disabled = !isWebUsbSupported();
      }
    });
  }

  if (btnFlashDfuFile && dfuFileInput) {
    if (!isWebUsbSupported()) {
      btnFlashDfuFile.disabled = true;
      btnFlashDfuFile.title = "WebUSB requires Chrome or Edge";
    }
    btnFlashDfuFile.addEventListener("click", () => dfuFileInput.click());
    dfuFileInput.addEventListener("change", async () => {
      const file = dfuFileInput.files?.[0];
      dfuFileInput.value = "";
      if (!file) return;
      btnFlashDfuFile.disabled = true;
      try {
        const buf = await file.arrayBuffer();
        const { device: dfuDevice, flashKb } = await acquireDfuDeviceWithAutoReboot();
        await flashBufferWithProgress(buf, file.name, dfuDevice, flashKb);
      } catch (err) {
        oryxBuildStatus.textContent = "DFU ERROR: " + (err instanceof Error ? err.message : String(err));
      } finally {
        btnFlashDfuFile.disabled = !isWebUsbSupported();
      }
    });
  }

  return {
    onActivate() {
      if (!oryxIframe.src && oryxIframe.dataset.src) {
        oryxIframe.src = oryxIframe.dataset.src;
      }
      void refreshOryxRuns();
    },
  };
}
