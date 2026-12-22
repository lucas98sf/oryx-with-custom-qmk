import "./styles/nerv.css";
import { initMusicJukebox } from "./modules/music-jukebox.js";
import { initWirelessStudio } from "./modules/wireless-gif.js";
import { initWirelessSerial } from "./modules/wireless-serial.js";
import { initOryxPanel } from "./modules/oryx-panel.js";

// --- Theme Switcher (EVA-02 Asuka default / EVA-01 Shinji) ---
const btnToggleTheme = document.getElementById("btnToggleTheme");
const themeBadge = document.getElementById("themeBadge");
const brandUnit = document.getElementById("brandUnit");

function applyTheme(theme) {
  if (theme === "eva01") {
    document.body.setAttribute("data-theme", "eva01");
    btnToggleTheme.textContent = "UNIT-01 // SHINJI";
    themeBadge.textContent = "PATTERN: VIOLET";
    if (brandUnit) brandUnit.textContent = "EVA-01";
  } else {
    document.body.removeAttribute("data-theme");
    btnToggleTheme.textContent = "UNIT-02 // ASUKA";
    themeBadge.textContent = "PATTERN: RED";
    if (brandUnit) brandUnit.textContent = "EVA-02";
  }
  localStorage.setItem("ml_studio_theme", theme);
}

applyTheme(localStorage.getItem("ml_studio_theme") || "eva02");
btnToggleTheme.addEventListener("click", () => {
  const cur = document.body.getAttribute("data-theme") === "eva01" ? "eva01" : "eva02";
  applyTheme(cur === "eva02" ? "eva01" : "eva02");
});

// --- Initialize Modules ---
initMusicJukebox();
const wireless = initWirelessStudio();
initWirelessSerial({ getZgifBinary: wireless.buildZgifBinary });
const oryx = initOryxPanel();

// --- Top-Level Navigation Tabs ---
const tabs = {
  music:    { btn: document.getElementById("btnTabMusic"),    el: document.getElementById("tabMusic") },
  wireless: { btn: document.getElementById("btnTabWireless"), el: document.getElementById("tabWireless") },
  oryx:     { btn: document.getElementById("btnTabOryx"),     el: document.getElementById("tabOryx") },
};

function switchTab(activeKey) {
  for (const [k, t] of Object.entries(tabs)) {
    const on = k === activeKey;
    t.el.style.display = on ? "grid" : "none";
    t.btn.classList.toggle("active", on);
  }
  if (activeKey === "wireless") wireless.refreshLocalStatus();
  if (activeKey === "oryx") oryx.onActivate();
}

tabs.music.btn.addEventListener("click", () => switchTab("music"));
tabs.wireless.btn.addEventListener("click", () => switchTab("wireless"));
tabs.oryx.btn.addEventListener("click", () => switchTab("oryx"));
