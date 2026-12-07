import { state } from "./state.js";
import { api, listView, mobileQuery, tagPane } from "./core.js";
import { getItemHeight, renderItems } from "./items.js";
import { syncFromServer } from "./mutations.js";

// -------------------------------------------------------------------
// Auth
// -------------------------------------------------------------------

export async function loadCurrentUser() {
  const data = await api("/me");
  if (data && !data.error) {
    state.currentUserId = data.id;
    document.getElementById("user-display").textContent = data.display_name || data.username;
  }
}

// -------------------------------------------------------------------
// Mobile panel toggles
// -------------------------------------------------------------------

export const panelBackdrop = document.getElementById("panel-backdrop");
const sidebar = document.getElementById("sidebar");

export function closePanels() {
  sidebar.classList.remove("panel-open");
  tagPane.classList.remove("panel-open");
  document.body.classList.remove("panel-active");
}

// True for a moment after a tap outside closed the panels, so that same tap
// doesn't also land on the list underneath (see init()).
let panelRecentlyClosed = false;

// -------------------------------------------------------------------
// Background polling (sync from other devices)
// -------------------------------------------------------------------

const POLL_MIN = 5000;      // start at 5 seconds
const POLL_MAX = 30000;     // slow down to 30 seconds
const IDLE_TIMEOUT = 300000; // 5 minutes
let pollTimer = null;
let pollInterval = POLL_MIN;

function onUserActivity() {
  const wasIdle = Date.now() - state.lastActivity > IDLE_TIMEOUT;
  state.lastActivity = Date.now();
  if (wasIdle) {
    pollInterval = POLL_MIN;
    syncFromServer();
    startPolling();
  }
}

export function resetPollInterval() {
  pollInterval = POLL_MIN;
}

function schedulePollTick() {
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!state.currentListId || document.hidden) return;
    if (Date.now() - state.lastActivity > IDLE_TIMEOUT) return;
    syncFromServer();
    // Slow down if no changes were detected (pollInterval unchanged),
    // speed up if syncFromServer detected changes (it calls resetPollInterval)
    pollInterval = Math.min(pollInterval * 1.5, POLL_MAX);
    schedulePollTick();
  }, pollInterval);
}

export function startPolling() {
  stopPolling();
  pollInterval = POLL_MIN;
  schedulePollTick();
}

function stopPolling() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  document.getElementById("btn-logout").addEventListener("click", async () => {
    await api("/logout", { method: "POST" });
    window.location.href = "/";
  });

  document.getElementById("btn-toggle-sidebar").addEventListener("click", () => {
    const opening = !sidebar.classList.contains("panel-open");
    closePanels();
    if (opening) {
      sidebar.classList.add("panel-open");
      document.body.classList.add("panel-active");
    }
  });

  document.getElementById("btn-toggle-tagpane").addEventListener("click", () => {
    if (!state.currentListId) return;
    const opening = !tagPane.classList.contains("panel-open");
    closePanels();
    if (opening) {
      tagPane.classList.add("panel-open");
      document.body.classList.add("panel-active");
    }
  });

  document.addEventListener("touchstart", (e) => {
    if (!document.body.classList.contains("panel-active")) return;
    if (sidebar.contains(e.target) || tagPane.contains(e.target)) return;
    if (e.target.closest(".header-toggle")) return;
    closePanels();
    panelRecentlyClosed = true;
    setTimeout(() => { panelRecentlyClosed = false; }, 800);
  }, true);

  // Block ALL events on list-view items while panels are open or just closed.
  // iOS WebKit ignores pointer-events:none for touch events and replays them
  // when the property is removed, so we must guard in JS.
  for (const evt of ["touchstart", "touchend", "click", "mousedown", "mouseup"]) {
    document.addEventListener(evt, (e) => {
      if (!panelRecentlyClosed && !document.body.classList.contains("panel-active")) return;
      if (listView && listView.contains(e.target)) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    }, true);
  }

  // Handle mobile breakpoint changes
  mobileQuery.addEventListener("change", (e) => {
    if (!e.matches) closePanels();
    state.ITEM_HEIGHT = getItemHeight();
    if (state.currentListId) renderItems();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
    } else {
      state.lastActivity = Date.now();
      syncFromServer();
      startPolling();
    }
  });

  for (const evt of ["mousedown", "keydown", "touchstart", "scroll"]) {
    document.addEventListener(evt, onUserActivity, { passive: true, capture: true });
  }
}
