import { flashBinViaWebUsb, isWebUsbSupported } from "./webusb-dfu.js";

export function initOryxPanel() {
  const oryxIframe = document.getElementById("oryxIframe");
  const oryxRevBadge = document.getElementById("oryxRevBadge");
  const qmkRevBadge = document.getElementById("qmkRevBadge");
  const oryxRunBadge = document.getElementById("oryxRunBadge");
  const oryxBuildStatus = document.getElementById("oryxBuildStatus");
  const btnTriggerOryxBuild = document.getElementById("btnTriggerOryxBuild");
  const btnDownloadAndKeymapp = document.getElementById("btnDownloadAndKeymapp");
  const btnFetchAndFlashDfu = document.getElementById("btnFetchAndFlashDfu");
  const txtGhToken = document.getElementById("txtGhToken");
  const btnFlashDfuFile = document.getElementById("btnFlashDfuFile");
  const dfuFileInput = document.getElementById("dfuFileInput");
  const dfuProgressWrap = document.getElementById("dfuProgressWrap");
  const dfuProgressBar = document.getElementById("dfuProgressBar");
  const btnRefreshOryxRuns = document.getElementById("btnRefreshOryxRuns");
  const lnkOryxActions = document.getElementById("lnkOryxActions");
  const oryxFrameWrap = document.getElementById("oryxFrameWrap");
  const rngOryxZoom = document.getElementById("rngOryxZoom");
  const lblOryxZoom = document.getElementById("lblOryxZoom");

  function applyZoom(pct) {
    const clamped = Math.max(55, Math.min(100, parseInt(pct, 10) || 75));
    oryxFrameWrap.style.setProperty("--oryx-zoom", String(clamped / 100));
    rngOryxZoom.value = String(clamped);
    lblOryxZoom.textContent = `${clamped}%`;
    localStorage.setItem("ml_oryx_zoom", String(clamped));
  }
  applyZoom(localStorage.getItem("ml_oryx_zoom") || "75");
  rngOryxZoom.addEventListener("input", () => applyZoom(rngOryxZoom.value));

  async function refreshRepoVersions() {
    try {
      const res = await fetch("https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/commits?sha=oryx&per_page=1");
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

  async function refreshOryxRuns() {
    refreshRepoVersions();
    oryxRunBadge.textContent = "CHECKING...";
    try {
      const r = await fetch("https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml/runs?per_page=1");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      const run = data.workflow_runs && data.workflow_runs[0];
      if (!run) {
        oryxRunBadge.textContent = "NO RUNS";
        return;
      }
      const st = run.status === "completed" ? (run.conclusion || "done") : run.status;
      qmkRevBadge.textContent = `QMK: #${run.run_number}`;
      qmkRevBadge.className = "badge " + (st === "success" ? "ok" : "warn");
      oryxRunBadge.textContent = `BUILD: ${st.toUpperCase()}`;
      oryxRunBadge.className = "badge " + (st === "success" ? "ok" : (st === "failure" ? "warn" : ""));
      lnkOryxActions.href = run.html_url;
      oryxBuildStatus.innerHTML = `RUN <code>#${run.run_number}</code> [${st.toUpperCase()}] — UPDATED ${new Date(run.updated_at).toLocaleString()}.`;
    } catch {
      oryxRunBadge.textContent = "STATUS OFFLINE";
    }
  }

  btnTriggerOryxBuild.addEventListener("click", async () => {
    btnTriggerOryxBuild.disabled = true;
    oryxBuildStatus.textContent = "DISPATCHING GITHUB ACTIONS WORKFLOW...";
    try {
      const r = await fetch("/api/oryx/build", { method: "POST" });
      if (r.ok) {
        oryxBuildStatus.textContent = "WORKFLOW DISPATCHED VIA LOCAL GH CLI // REFRESHING...";
        setTimeout(refreshOryxRuns, 2500);
        btnTriggerOryxBuild.disabled = false;
        return;
      }
    } catch {}
    window.open("https://github.com/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml", "_blank", "noopener");
    oryxBuildStatus.textContent = "OPENED GITHUB ACTIONS PAGE (RUN jukebox\\jukebox.cmd LOCALLY FOR 1-CLICK DISPATCH).";
    btnTriggerOryxBuild.disabled = false;
  });

  btnRefreshOryxRuns.addEventListener("click", refreshOryxRuns);

  btnDownloadAndKeymapp.addEventListener("click", async () => {
    btnDownloadAndKeymapp.disabled = true;
    oryxBuildStatus.textContent = "DOWNLOADING LATEST .BIN ARTIFACT & LAUNCHING KEYMAPP...";
    try {
      const r = await fetch("/api/oryx/download-latest", { method: "POST" });
      const j = await r.json();
      if (r.ok && j.ok) {
        oryxBuildStatus.textContent = j.output;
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

  async function extractFirstBinFromZip(zipBuffer) {
    const bytes = new Uint8Array(zipBuffer);
    const view = new DataView(zipBuffer);
    // Find End of Central Directory (0x06054b50)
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
          w.write(comp);
          w.close();
          const out = await new Response(ds.readable).arrayBuffer();
          return { name, buffer: out };
        }
        throw new Error(`Unsupported ZIP compression method ${method}`);
      }
      ptr += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error("No .bin file found inside artifact ZIP");
  }

  async function flashBufferWithProgress(buf, label) {
    if (dfuProgressWrap) dfuProgressWrap.style.display = "block";
    if (dfuProgressBar) dfuProgressBar.style.width = "0%";
    oryxBuildStatus.textContent = `FLASHING ${label} VIA WEBUSB DFU...`;
    await flashBinViaWebUsb(buf, {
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
        oryxBuildStatus.textContent = "FETCHING LATEST CI FIRMWARE .BIN...";
        let binBuf = null;
        let label = "firmware.bin";
        // 1. Try local serve.ps1 proxy first (zero token required)
        try {
          const localRes = await fetch("/api/oryx/latest-bin");
          if (localRes.ok) {
            binBuf = await localRes.arrayBuffer();
            const fwName = localRes.headers.get("X-Firmware-Name") || "firmware.bin";
            const runId = localRes.headers.get("X-Run-Id") || "";
            label = `${fwName}${runId ? ` (run #${runId})` : ""}`;
          }
        } catch {}

        // 2. Fallback to GitHub REST API with optional PAT (for GitHub Pages mode)
        if (!binBuf) {
          const token = (txtGhToken?.value || localStorage.getItem("ml_gh_pat") || "").trim();
          if (!token) {
            throw new Error("Run jukebox\\jukebox.cmd locally, or enter a GitHub PAT (actions:read) below to fetch directly on GitHub Pages.");
          }
          const hdrs = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
          const runsRes = await fetch(
            "https://api.github.com/repos/lucas98sf/oryx-with-custom-qmk/actions/workflows/fetch-and-build-layout.yml/runs?status=success&per_page=1",
            { headers: hdrs }
          );
          if (!runsRes.ok) throw new Error(`GitHub runs API HTTP ${runsRes.status}`);
          const runsJson = await runsRes.json();
          const run = runsJson.workflow_runs?.[0];
          if (!run) throw new Error("No successful workflow run found");

          const artRes = await fetch(run.artifacts_url, { headers: hdrs });
          if (!artRes.ok) throw new Error(`GitHub artifacts API HTTP ${artRes.status}`);
          const artJson = await artRes.json();
          const art = artJson.artifacts?.[0];
          if (!art) throw new Error(`No artifact found for run #${run.run_number}`);

          oryxBuildStatus.textContent = `DOWNLOADING ${art.name} (RUN #${run.run_number})...`;
          const zipRes = await fetch(art.archive_download_url, { headers: hdrs });
          if (!zipRes.ok) throw new Error(`Artifact download HTTP ${zipRes.status}`);
          const extracted = await extractFirstBinFromZip(await zipRes.arrayBuffer());
          binBuf = extracted.buffer;
          label = `${extracted.name} (run #${run.run_number})`;
        }

        await flashBufferWithProgress(binBuf, label);
      } catch (err) {
        oryxBuildStatus.textContent = "CI DFU ERROR: " + err.message;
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
        await flashBufferWithProgress(await file.arrayBuffer(), file.name);
      } catch (err) {
        oryxBuildStatus.textContent = "DFU ERROR: " + err.message;
      } finally {
        btnFlashDfuFile.disabled = !isWebUsbSupported();
      }
    });
  }

  return {
    onActivate() {
      if (!oryxIframe.src) oryxIframe.src = oryxIframe.dataset.src;
      refreshOryxRuns();
    },
  };
}
