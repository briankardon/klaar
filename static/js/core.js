/* Klaar – front-end logic */
const KLAAR_VERSION = "0.22.1";
console.log(`Klaar v${KLAAR_VERSION}`);

// On-screen debug log (mobile only — long-press title to toggle)
const _dbgEl = document.getElementById("debug-log");
const _isMobile = window.matchMedia("(max-width: 768px)").matches;
document.getElementById("debug-copy")?.addEventListener("click", () => {
  const lines = _dbgEl.querySelectorAll("div");
  const text = Array.from(lines).map(l => l.textContent).join("\n");
  navigator.clipboard.writeText(text).then(() => {
    document.getElementById("debug-copy").textContent = "Copied!";
    setTimeout(() => { document.getElementById("debug-copy").textContent = "Copy"; }, 1500);
  });
});
function dbg(msg) {
  console.log(msg);
  if (!_isMobile || !_dbgEl) return;
  const line = document.createElement("div");
  line.textContent = `${new Date().toLocaleTimeString()} ${msg}`;
  _dbgEl.appendChild(line);
  _dbgEl.scrollTop = _dbgEl.scrollHeight;
}

// Global error logging (mainly for mobile where console isn't visible)
window.addEventListener("error", (e) => {
  const where = e.filename ? `${e.filename.split("/").pop()}:${e.lineno}:${e.colno}` : "?";
  dbg(`ERROR: ${e.message} (${where})`);
});
window.addEventListener("unhandledrejection", (e) => {
  dbg(`UNHANDLED REJECTION: ${e.reason?.message || e.reason}`);
});

const API = "/api";

// DOM refs
const listIndex = document.getElementById("list-index");
const listView = document.getElementById("list-view");
const emptyState = document.getElementById("empty-state");
const listTitle = document.getElementById("list-title");
const itemsEl = document.getElementById("items");
const btnNewList = document.getElementById("btn-new-list");
const collapseBar = document.getElementById("collapse-bar");
const foldGutter = document.getElementById("fold-gutter");
const tagPane = document.getElementById("tag-pane");
const paneDivider = document.getElementById("pane-divider");
const tagListEl = document.getElementById("tag-list");
const btnNewTag = document.getElementById("btn-new-tag");
const searchInput = document.getElementById("search-input");
const filterBar = document.getElementById("filter-bar");

const mobileQuery = window.matchMedia("(max-width: 768px)");
let currentListId = null;
let currentItems = [];          // latest items from server
let currentTags = [];           // tag definitions for current list
const collapsedIds = new Set();  // client-side collapse state
const selectedIds = new Set();   // client-side selection state
let lastSelectedId = null;       // anchor for shift-click range selection
const hiddenTagIds = new Set();  // client-side tag visibility state
const textFilters = [];          // [{pattern: string, regex: RegExp}]
const tagFilters = [];           // [{tagId, condition}] — multiple per tag allowed
let currentSort = null;          // {tagId, direction} | {type:"date"|"done", direction} | null
let _stashedSort = null;         // sort saved when date filter is toggled on; restored on toggle off
// Completion filter is two independent toggles. An item passes if it's active
// and showActive, or done and showDone. The UI never lets both go false (it
// flips the other on), so "nothing shows" is unreachable through clicks.
let showActive = true;
let showDone = true;
let dateFilterActive = false;    // when true, only items with any date-valued tag match
let currentViews = [];           // [{id, name, ...state}]
let activeViewId = null;         // currently applied view
let _autoEditId = null;          // item ID to auto-open mobile editor on next render
let _keyboardHolder = null;      // temp offscreen input to keep iOS keyboard alive across await

// -------------------------------------------------------------------
// Pane divider (resizable tag pane, desktop only)
// -------------------------------------------------------------------

const TAG_PANE_MIN = 120;
const TAG_PANE_MAX = 500;

(function initPaneDivider() {
  const savedWidth = localStorage.getItem("klaar-tagpane-width");
  if (savedWidth) tagPane.style.width = savedWidth + "px";

  let dragging = false;

  paneDivider.addEventListener("mousedown", (e) => {
    e.preventDefault();
    dragging = true;
    paneDivider.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });

  document.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const newWidth = Math.max(TAG_PANE_MIN, Math.min(TAG_PANE_MAX, document.documentElement.clientWidth - e.clientX));
    tagPane.style.width = newWidth + "px";
  });

  document.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    paneDivider.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    localStorage.setItem("klaar-tagpane-width", parseInt(tagPane.style.width));
  });
})();

function showPaneDivider() {
  if (!mobileQuery.matches) {
    paneDivider.style.display = "block";
    showTextRuler();
    // Clamp any previously-saved width against current viewport/content
    requestAnimationFrame(clampTextWidth);
  }
}

function hidePaneDivider() {
  paneDivider.style.display = "none";
  hideTextRuler();
}

// -------------------------------------------------------------------
// Item text column width (ruler-style marker)
// -------------------------------------------------------------------

const TEXT_WIDTH_MIN = 100;
const TEXT_WIDTH_MAX = 800;
const textRuler = document.getElementById("text-ruler");
const textRulerMarker = document.getElementById("text-ruler-marker");

function clampTextWidth() {
  const container = document.getElementById("items-container");
  if (!container || container.clientWidth === 0) return;
  const overflow = container.scrollWidth - container.clientWidth;
  if (overflow > 0) {
    const currentRaw = getComputedStyle(document.documentElement).getPropertyValue("--item-text-width").trim();
    const current = parseInt(currentRaw) || 400;
    const clamped = Math.max(TEXT_WIDTH_MIN, current - overflow);
    document.documentElement.style.setProperty("--item-text-width", clamped + "px");
  }
}

(function initTextRuler() {
  const saved = localStorage.getItem("klaar-text-width");
  if (saved) document.documentElement.style.setProperty("--item-text-width", saved + "px");

  let dragging = false;
  let containerLeft = 0;

  textRulerMarker.addEventListener("mousedown", (e) => {
    e.preventDefault();
    dragging = true;
    textRulerMarker.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    // Capture the ruler's left edge once at drag start
    containerLeft = textRuler.getBoundingClientRect().left;
  });

  document.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    // 16px fold-gutter + 0.3rem (~4.8px) item padding offset from ruler left
    const rawWidth = e.clientX - containerLeft - 16 - 4.8;
    const newWidth = Math.max(TEXT_WIDTH_MIN, Math.min(TEXT_WIDTH_MAX, rawWidth));
    document.documentElement.style.setProperty("--item-text-width", newWidth + "px");
    // Reading scrollWidth forces layout; if visible rows overflow, clamp.
    const container = document.getElementById("items-container");
    const overflow = container.scrollWidth - container.clientWidth;
    if (overflow > 0) {
      const clamped = Math.max(TEXT_WIDTH_MIN, newWidth - overflow);
      document.documentElement.style.setProperty("--item-text-width", clamped + "px");
    }
  });

  document.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    textRulerMarker.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    const current = getComputedStyle(document.documentElement).getPropertyValue("--item-text-width").trim();
    localStorage.setItem("klaar-text-width", parseInt(current));
  });
})();

function showTextRuler() {
  if (!mobileQuery.matches) textRuler.style.display = "block";
}

function hideTextRuler() {
  textRuler.style.display = "none";
}

// -------------------------------------------------------------------
// API helpers
// -------------------------------------------------------------------

// -------------------------------------------------------------------
// Caret position helpers (for arrow-key navigation between items)
// -------------------------------------------------------------------

const _measureCanvas = document.createElement("canvas");
function _measureCtx() { return _measureCanvas.getContext("2d"); }

function getCaretPixelX(input) {
  const ctx = _measureCtx();
  ctx.font = getComputedStyle(input).font;
  const textWidth = ctx.measureText(input.value.substring(0, input.selectionStart)).width;
  const rect = input.getBoundingClientRect();
  const padLeft = parseFloat(getComputedStyle(input).paddingLeft) || 0;
  return rect.left + padLeft + textWidth - input.scrollLeft;
}

function setCaretFromPixelX(input, targetX) {
  const ctx = _measureCtx();
  ctx.font = getComputedStyle(input).font;
  const rect = input.getBoundingClientRect();
  const padLeft = parseFloat(getComputedStyle(input).paddingLeft) || 0;
  const relX = targetX - rect.left - padLeft + input.scrollLeft;
  let best = 0;
  let bestDist = Math.abs(relX);
  for (let i = 1; i <= input.value.length; i++) {
    const w = ctx.measureText(input.value.substring(0, i)).width;
    const dist = Math.abs(w - relX);
    if (dist < bestDist) { best = i; bestDist = dist; }
    else break;
  }
  input.setSelectionRange(best, best);
}

// -------------------------------------------------------------------
// Item tag helpers (tags are [{id, value}, ...])
// -------------------------------------------------------------------

function itemHasTag(item, tagId) {
  return item.tags.some((t) => t.id === tagId);
}

function itemTagValue(item, tagId) {
  const t = item.tags.find((t) => t.id === tagId);
  return t ? t.value : undefined;
}

function addTagToItem(item, tagId, value = null) {
  if (!itemHasTag(item, tagId)) {
    item.tags.push({ id: tagId, value });
  }
}

function removeTagFromItemData(item, tagId) {
  item.tags = item.tags.filter((t) => t.id !== tagId);
}

function setTagValue(item, tagId, value) {
  const t = item.tags.find((t) => t.id === tagId);
  if (t) t.value = value;
}

// Apply a just-committed tag value to other selected items that share the
// same tag. Caller is responsible for updating the editing item itself.
// spreadMode:
//   null         → no spread (used for blur/abort paths)
//   "overwrite"  → set value on every selected item that has the tag
//   "fillBlanks" → only set where the selected item has no existing value
// Requires the editing item to be in the selection; otherwise editing a
// stray bubble on an unselected item could silently mutate others.
function spreadTagValueToSelection(editItemId, tagId, newVal, spreadMode) {
  if (!spreadMode || newVal == null || selectedIds.size <= 1 || !selectedIds.has(editItemId)) {
    return;
  }
  const fillBlanksOnly = spreadMode === "fillBlanks";
  const updates = [];
  for (const selId of selectedIds) {
    if (selId === editItemId) continue;
    const selItem = currentItems.find((it) => it.id === selId);
    if (!selItem || !itemHasTag(selItem, tagId)) continue;
    if (fillBlanksOnly && itemTagValue(selItem, tagId) != null) continue;
    setTagValue(selItem, tagId, newVal);
    updates.push({ id: selId, tags: [...selItem.tags] });
  }
  if (updates.length > 0) {
    api(`/lists/${currentListId}/items`, {
      method: "PATCH",
      body: { updates },
    }).then(settleMutation, onMutationFailed);
  }
}

// Format ISO date strings as friendly relative labels
function friendlyDate(val) {
  if (!val || typeof val !== "string") return null;
  // Match ISO dates: 2026-04-10, 2026-04-10T14:30:00Z, etc.
  if (!/^\d{4}-\d{2}-\d{2}/.test(val)) return null;

  // Date-only strings (YYYY-MM-DD) must be parsed as local, not UTC
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(val);
  let parsed;
  if (dateOnly) {
    const [y, m, d] = val.split("-").map(Number);
    parsed = new Date(y, m - 1, d);
  } else {
    parsed = new Date(val);
  }
  if (isNaN(parsed)) return null;

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  const diffDays = Math.round((target - today) / 86400000);

  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  let label;
  if (diffDays === 0) label = "Today";
  else if (diffDays === 1) label = "Tomorrow";
  else if (diffDays === -1) label = "Yesterday";
  else if (diffDays >= 2 && diffDays <= 6) label = `This ${dayNames[target.getDay()]}`;
  else if (diffDays === 7) label = `Next ${dayNames[target.getDay()]}`;
  else if (diffDays >= -6 && diffDays <= -2) label = `Last ${dayNames[target.getDay()]}`;
  else {
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const yr = target.getFullYear() !== now.getFullYear() ? `, ${target.getFullYear()}` : "";
    label = `${months[target.getMonth()]} ${target.getDate()}${yr}`;
  }

  // Append time if non-midnight
  if (parsed.getHours() !== 0 || parsed.getMinutes() !== 0) {
    label += " " + parsed.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return label;
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    window.location.href = "/";
    return null;
  }
  if (res.status === 204) return null;
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("application/json")) return { error: "not json", status: res.status };
  return res.json();
}

