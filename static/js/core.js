import { selectedIds, state } from "./state.js";
import { onMutationFailed, settleMutation } from "./mutations.js";

// -------------------------------------------------------------------
// Core: version, DOM references and small helpers used everywhere
// -------------------------------------------------------------------

const KLAAR_VERSION = "0.23.0";

// Whether the page loaded in the mobile layout. Fixed for the life of the
// page; use mobileQuery.matches where a live answer is needed.
export const _isMobile = window.matchMedia("(max-width: 768px)").matches;

const API = "/api";

// DOM refs
export const listIndex = document.getElementById("list-index");
export const listView = document.getElementById("list-view");
export const emptyState = document.getElementById("empty-state");
export const listTitle = document.getElementById("list-title");
export const itemsEl = document.getElementById("items");
export const btnNewList = document.getElementById("btn-new-list");
export const collapseBar = document.getElementById("collapse-bar");
export const foldGutter = document.getElementById("fold-gutter");
export const tagPane = document.getElementById("tag-pane");
const paneDivider = document.getElementById("pane-divider");
export const tagListEl = document.getElementById("tag-list");
export const btnNewTag = document.getElementById("btn-new-tag");
export const searchInput = document.getElementById("search-input");
export const filterBar = document.getElementById("filter-bar");

export const mobileQuery = window.matchMedia("(max-width: 768px)");

// -------------------------------------------------------------------
// Pane divider (resizable tag pane, desktop only)
// -------------------------------------------------------------------

const TAG_PANE_MIN = 120;
const TAG_PANE_MAX = 500;

export function showPaneDivider() {
  if (!mobileQuery.matches) {
    paneDivider.style.display = "block";
    showTextRuler();
    // Clamp any previously-saved width against current viewport/content
    requestAnimationFrame(clampTextWidth);
  }
}

export function hidePaneDivider() {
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

function showTextRuler() {
  if (!mobileQuery.matches) textRuler.style.display = "block";
}

function hideTextRuler() {
  textRuler.style.display = "none";
}

// -------------------------------------------------------------------
// Caret position helpers (for arrow-key navigation between items)
// -------------------------------------------------------------------

const _measureCanvas = document.createElement("canvas");
function _measureCtx() { return _measureCanvas.getContext("2d"); }

export function getCaretPixelX(input) {
  const ctx = _measureCtx();
  ctx.font = getComputedStyle(input).font;
  const textWidth = ctx.measureText(input.value.substring(0, input.selectionStart)).width;
  const rect = input.getBoundingClientRect();
  const padLeft = parseFloat(getComputedStyle(input).paddingLeft) || 0;
  return rect.left + padLeft + textWidth - input.scrollLeft;
}

export function setCaretFromPixelX(input, targetX) {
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

export function itemHasTag(item, tagId) {
  return item.tags.some((t) => t.id === tagId);
}

export function itemTagValue(item, tagId) {
  const t = item.tags.find((t) => t.id === tagId);
  return t ? t.value : undefined;
}

export function addTagToItem(item, tagId, value = null) {
  if (!itemHasTag(item, tagId)) {
    item.tags.push({ id: tagId, value });
  }
}

export function removeTagFromItemData(item, tagId) {
  item.tags = item.tags.filter((t) => t.id !== tagId);
}

export function setTagValue(item, tagId, value) {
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
export function spreadTagValueToSelection(editItemId, tagId, newVal, spreadMode) {
  if (!spreadMode || newVal == null || selectedIds.size <= 1 || !selectedIds.has(editItemId)) {
    return;
  }
  const fillBlanksOnly = spreadMode === "fillBlanks";
  const updates = [];
  for (const selId of selectedIds) {
    if (selId === editItemId) continue;
    const selItem = state.currentItems.find((it) => it.id === selId);
    if (!selItem || !itemHasTag(selItem, tagId)) continue;
    if (fillBlanksOnly && itemTagValue(selItem, tagId) != null) continue;
    setTagValue(selItem, tagId, newVal);
    updates.push({ id: selId, tags: [...selItem.tags] });
  }
  if (updates.length > 0) {
    api(`/lists/${state.currentListId}/items`, {
      method: "PATCH",
      body: { updates },
    }).then(settleMutation, onMutationFailed);
  }
}

// Format ISO date strings as friendly relative labels
export function friendlyDate(val) {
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

export async function api(path, opts = {}) {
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

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  console.log(`Klaar v${KLAAR_VERSION}`);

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
}
