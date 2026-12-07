// -------------------------------------------------------------------
// Auth
// -------------------------------------------------------------------

document.getElementById("btn-logout").addEventListener("click", async () => {
  await api("/logout", { method: "POST" });
  window.location.href = "/";
});

let currentUserId = null;
async function loadCurrentUser() {
  const data = await api("/me");
  if (data && !data.error) {
    currentUserId = data.id;
    document.getElementById("user-display").textContent = data.display_name || data.username;
  }
}

// -------------------------------------------------------------------
// Mobile panel toggles
// -------------------------------------------------------------------

const panelBackdrop = document.getElementById("panel-backdrop");
const sidebar = document.getElementById("sidebar");

function closePanels() {
  sidebar.classList.remove("panel-open");
  tagPane.classList.remove("panel-open");
  document.body.classList.remove("panel-active");
}

document.getElementById("btn-toggle-sidebar").addEventListener("click", () => {
  const opening = !sidebar.classList.contains("panel-open");
  closePanels();
  if (opening) {
    sidebar.classList.add("panel-open");
    document.body.classList.add("panel-active");
  }
});

document.getElementById("btn-toggle-tagpane").addEventListener("click", () => {
  if (!currentListId) return;
  const opening = !tagPane.classList.contains("panel-open");
  closePanels();
  if (opening) {
    tagPane.classList.add("panel-open");
    document.body.classList.add("panel-active");
  }
});

// Close panels when tapping outside them
let panelRecentlyClosed = false;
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
  ITEM_HEIGHT = getItemHeight();
  if (currentListId) renderItems();
});

// -------------------------------------------------------------------
// Background polling (sync from other devices)
// -------------------------------------------------------------------

const POLL_MIN = 5000;      // start at 5 seconds
const POLL_MAX = 30000;     // slow down to 30 seconds
const IDLE_TIMEOUT = 300000; // 5 minutes
let lastActivity = Date.now();
let pollTimer = null;
let pollInterval = POLL_MIN;

function onUserActivity() {
  const wasIdle = Date.now() - lastActivity > IDLE_TIMEOUT;
  lastActivity = Date.now();
  if (wasIdle) {
    pollInterval = POLL_MIN;
    syncFromServer();
    startPolling();
  }
}

function resetPollInterval() {
  pollInterval = POLL_MIN;
}

function schedulePollTick() {
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!currentListId || document.hidden) return;
    if (Date.now() - lastActivity > IDLE_TIMEOUT) return;
    syncFromServer();
    // Slow down if no changes were detected (pollInterval unchanged),
    // speed up if syncFromServer detected changes (it calls resetPollInterval)
    pollInterval = Math.min(pollInterval * 1.5, POLL_MAX);
    schedulePollTick();
  }, pollInterval);
}

function startPolling() {
  stopPolling();
  pollInterval = POLL_MIN;
  schedulePollTick();
}

function stopPolling() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopPolling();
  } else {
    lastActivity = Date.now();
    syncFromServer();
    startPolling();
  }
});

for (const evt of ["mousedown", "keydown", "touchstart", "scroll"]) {
  document.addEventListener(evt, onUserActivity, { passive: true, capture: true });
}

