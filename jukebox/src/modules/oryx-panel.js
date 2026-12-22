import { flashBinViaWebUsb, isWebUsbSupported } from "./webusb-dfu.js";

export function initOryxPanel() {
  const oryxIframe = document.getElementById("oryxIframe");
  const oryxRevBadge = document.getElementById("oryxRevBadge");
  const qmkRevBadge = document.getElementById("qmkRevBadge");
  const oryxRunBadge = document.getElementById("oryxRunBadge");
  const oryxBuildStatus = document.getElementById("oryxBuildStatus");
  const btnTriggerOryxBuild = document.getElementById("btnTriggerOryxBuild");
  const btnDownloadAndKeymapp = document.getElementById("btnDownloadAndKeymapp");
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
      if (dfuProgressWrap) dfuProgressWrap.style.display = "block";
      if (dfuProgressBar) dfuProgressBar.style.width = "0%";
      try {
        const buf = await file.arrayBuffer();
        await flashBinViaWebUsb(buf, {
          onProgress(pct, label) {
            if (dfuProgressBar) dfuProgressBar.style.width = `${pct}%`;
            oryxBuildStatus.textContent = `[DFU ${pct}%] ${label}`;
          },
          onLog(line) {
            oryxBuildStatus.textContent = line;
          },
        });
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
