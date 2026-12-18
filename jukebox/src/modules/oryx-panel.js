export function initOryxPanel() {
  const oryxIframe = document.getElementById("oryxIframe");
  const oryxRunBadge = document.getElementById("oryxRunBadge");
  const oryxBuildStatus = document.getElementById("oryxBuildStatus");
  const btnTriggerOryxBuild = document.getElementById("btnTriggerOryxBuild");
  const btnRefreshOryxRuns = document.getElementById("btnRefreshOryxRuns");
  const lnkOryxActions = document.getElementById("lnkOryxActions");

  async function refreshOryxRuns() {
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

  return {
    onActivate() {
      if (!oryxIframe.src) oryxIframe.src = oryxIframe.dataset.src;
      refreshOryxRuns();
    },
  };
}
