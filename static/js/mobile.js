import { selectedIds, state } from "./state.js";
import { api, itemsEl, mobileQuery } from "./core.js";
import { extendSelectionToItem, getChildRange } from "./selection.js";
import { MAX_DEPTH, renderItems } from "./items.js";
import {
  addItemAfter, addItemBefore, deleteItem, newItemSlotBelow, onMutationFailed, settleMutation,
} from "./mutations.js";
import { hideContextMenu, showContextMenu } from "./context-menu.js";

// -------------------------------------------------------------------
// Touch support (long-press context menu)
// -------------------------------------------------------------------

export const itemsContainer = document.getElementById("items-container");

let longPressActive = false;  // true while a long-press timer is running

export function setupItemTouch(li, itemId) {
  let longPressTimer = null;
  let startX = 0, startY = 0;
  let swipeEngaged = false;

  li.addEventListener("touchstart", (e) => {
    if (e.target.type === "checkbox") return;
    const touch = e.touches[0];
    startX = touch.clientX;
    startY = touch.clientY;
    swipeEngaged = false;
    longPressActive = true;

    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      longPressActive = false;
      window.getSelection()?.removeAllRanges();
      if (document.activeElement?.classList?.contains("item-text")) {
        document.activeElement.blur();
      }
      // If a selection already exists and the long-pressed item is outside
      // it, treat the gesture as "extend the selection to here" (range from
      // the far end of the existing selection to the pressed item). Then
      // auto-open the bottom sheet so the user can act on the new selection.
      if (selectedIds.size > 0 && !selectedIds.has(itemId)) {
        extendSelectionToItem(itemId);
      }
      showContextMenu(
        { preventDefault() {}, clientX: touch.clientX, clientY: touch.clientY },
        itemId, false
      );
      setTimeout(() => window.getSelection()?.removeAllRanges(), 50);
    }, 500);
  }, { passive: true });

  li.addEventListener("touchmove", (e) => {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; longPressActive = false; }
    if (!selectedIds.has(itemId)) return;
    const t = e.touches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    if (!swipeEngaged) {
      // Engage only when the gesture is clearly horizontal
      if (Math.abs(dx) >= 20 && Math.abs(dx) > Math.abs(dy) * 3) {
        swipeEngaged = true;
      }
    }
    if (swipeEngaged) e.preventDefault();
  }, { passive: false });

  li.addEventListener("touchend", (e) => {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    if (!swipeEngaged) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - startX;
    swipeEngaged = false;
    state._suppressNextClick = true;
    if (Math.abs(dx) >= 40) {
      const delta = dx > 0 ? 1 : -1;
      applyIndentToSelection(delta, itemId);
    }
  });
}

function applyIndentToSelection(delta, anchorId) {
  // Indent/outdent every item in the current selection (falls back to anchor)
  const ids = selectedIds.size > 0 ? [...selectedIds] : [anchorId];
  const updates = [];
  for (const id of ids) {
    const it = state.currentItems.find((x) => x.id === id);
    if (!it) continue;
    const newDepth = Math.max(0, Math.min(MAX_DEPTH, it.depth + delta));
    if (newDepth !== it.depth) {
      it.depth = newDepth;
      updates.push({ id, depth: newDepth });
    }
  }
  if (updates.length === 0) return;
  renderItems();
  api(`/lists/${state.currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
}

// -------------------------------------------------------------------
// Mobile reorder mode
// -------------------------------------------------------------------

const reorderBanner = document.getElementById("reorder-banner");
const reorderLabel = document.getElementById("reorder-label");

function enterReorderMode(itemId, hierarchy) {
  const item = state.currentItems.find((it) => it.id === itemId);
  if (!item) return;

  state.reorderItemId = itemId;
  const dataIdx = state.currentItems.indexOf(item);

  if (hierarchy) {
    const [start, end] = getChildRange(dataIdx);
    state.reorderBlockIds = new Set(state.currentItems.slice(dataIdx, end).map((it) => it.id));
  } else {
    state.reorderBlockIds = new Set([itemId]);
  }

  const label = item.text || "(untitled)";
  const count = state.reorderBlockIds.size;
  reorderLabel.textContent = count > 1
    ? `Moving: ${label} (+${count - 1})`
    : `Moving: ${label}`;

  reorderBanner.classList.remove("hidden");
  renderItems();  // re-render with drop zones
}

export function commitReorderAt(destIdx) {
  if (!state.reorderItemId) return;

  // Remove the block from current position
  const block = state.currentItems.filter((it) => state.reorderBlockIds.has(it.id));
  state.currentItems = state.currentItems.filter((it) => !state.reorderBlockIds.has(it.id));

  // Insert at destination (adjust index for removal shift)
  const insertAt = Math.min(destIdx, state.currentItems.length);
  state.currentItems.splice(insertAt, 0, ...block);

  exitReorderMode();
  renderItems();

  // Send reorder to server
  api(`/lists/${state.currentListId}/items/reorder`, {
    method: "POST",
    body: { order: state.currentItems.map((it) => it.id) },
  }).then(settleMutation, onMutationFailed);
}

function exitReorderMode() {
  if (state.reorderBlockIds) {
    for (const id of state.reorderBlockIds) {
      const el = itemsEl.querySelector(`.item[data-id="${id}"]`);
      if (el) el.classList.remove("drag-source");
    }
  }
  state.reorderItemId = null;
  state.reorderBlockIds = null;
  reorderBanner.classList.add("hidden");
  renderItems();  // re-render without drop zones
}

// -------------------------------------------------------------------
// Mobile per-item action popover (hamburger ☰ on each row opens it)
// -------------------------------------------------------------------

let itemMenuFor = null;
const itemMenuEl = document.getElementById("item-menu");

export function showItemMenu(itemId, anchorEl) {
  // No popover during reorder/add — those modes use full-row drop zones and
  // overlapping menus would conflict.
  if (state.reorderItemId || state.addModeItemId) return;
  itemMenuFor = itemId;
  // Render off-screen first so we can measure, then position.
  itemMenuEl.style.left = "-9999px";
  itemMenuEl.style.top = "-9999px";
  itemMenuEl.classList.remove("hidden");
  const ar = anchorEl.getBoundingClientRect();
  const mr = itemMenuEl.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight;
  // Horizontal: right-align to the anchor; clamp inside viewport.
  let left = ar.right - mr.width;
  if (left < 4) left = 4;
  if (left + mr.width > vw - 4) left = vw - 4 - mr.width;
  // Vertical: below if there's room, else above.
  let top = (ar.bottom + mr.height + 8 <= vh) ? ar.bottom + 4 : ar.top - mr.height - 4;
  if (top < 4) top = 4;
  itemMenuEl.style.left = left + "px";
  itemMenuEl.style.top = top + "px";
}

function hideItemMenu() {
  itemMenuEl.classList.add("hidden");
  itemMenuFor = null;
}

// -------------------------------------------------------------------
// Mobile add-mode: two glow drop-zones (above + below the chosen item)
// -------------------------------------------------------------------

function _addModeOutsideHandler(e) {
  if (e.target.closest(".add-dropzone")) return;
  exitAddMode();
}

function enterAddMode(itemId) {
  state.addModeItemId = itemId;
  renderItems();
  // Defer the doc-level cancel handler so the click that opened add mode
  // doesn't immediately close it. Register in capture phase so item text
  // click handlers (which stopPropagation in bubble) can't hide the cancel
  // from us.
  setTimeout(() => document.addEventListener("click", _addModeOutsideHandler, true), 0);
}

function exitAddMode() {
  if (!state.addModeItemId) return;
  state.addModeItemId = null;
  document.removeEventListener("click", _addModeOutsideHandler, true);
  renderItems();
}

export function renderAddDropZones() {
  const id = state.addModeItemId;
  const row = state.visibleList.findIndex((v) => v.item.id === id);
  if (row === -1) return;
  const item = state.currentItems.find((it) => it.id === id);
  if (!item) return;
  const depth = item.depth;
  const mk = (topPx, action) => {
    const dz = document.createElement("div");
    dz.className = "add-dropzone";
    dz.style.position = "absolute";
    dz.style.top = topPx + "px";
    dz.style.left = "0";
    dz.style.right = "0";
    dz.style.height = "20px";
    dz.style.zIndex = "50";
    dz.addEventListener("click", (e) => {
      e.stopPropagation();
      // iOS: focus an offscreen input synchronously inside the user-gesture
      // chain to keep the keyboard alive across the async add API call —
      // otherwise focusNewItem can't bring the keyboard back up.
      if (mobileQuery.matches) {
        if (state._keyboardHolder) state._keyboardHolder.remove();
        state._keyboardHolder = document.createElement("input");
        state._keyboardHolder.style.cssText = "position:fixed;top:-9999px;opacity:0;font-size:16px;";
        document.body.appendChild(state._keyboardHolder);
        state._keyboardHolder.focus();
      }
      exitAddMode();
      action();
    });
    itemsEl.appendChild(dz);
  };
  mk(row * state.ITEM_HEIGHT - 10, () => addItemBefore(id, depth));
  mk((row + 1) * state.ITEM_HEIGHT - 10, () => addItemAfter(id, depth));
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  // Suppress native context menu and text selection on mobile
  if (mobileQuery.matches) {
    window.oncontextmenu = (e) => { e.preventDefault(); return false; };
  }
  mobileQuery.addEventListener("change", (e) => {
    window.oncontextmenu = e.matches ? (ev) => { ev.preventDefault(); return false; } : null;
  });
  document.addEventListener("selectstart", (e) => {
    if (longPressActive && mobileQuery.matches) e.preventDefault();
  });

  document.getElementById("reorder-cancel").addEventListener("click", exitReorderMode);

  // While in reorder mode, any tap that isn't on a drop zone cancels the
  // move. Capture phase so item text click handlers (which stopPropagation in
  // bubble) can't hide outside taps from us. Bubble is left intact so the
  // canceling tap can still do its normal thing (e.g. select the tapped item,
  // or — on a double tap — open the editor on the second click).
  document.addEventListener("click", (e) => {
    if (!state.reorderItemId) return;
    if (e.target.closest(".reorder-dropzone")) return;
    exitReorderMode();
  }, true);
  document.getElementById("ctx-move").addEventListener("click", () => {
    const itemId = state.ctxItemId;
    hideContextMenu();
    enterReorderMode(itemId, false);
  });
  document.getElementById("ctx-move-hierarchy").addEventListener("click", () => {
    const itemId = state.ctxItemId;
    hideContextMenu();
    enterReorderMode(itemId, true);
  });
  document.getElementById("ctx-add-above").addEventListener("click", () => {
    const itemId = state.ctxItemId;
    const item = state.currentItems.find((it) => it.id === itemId);
    hideContextMenu();
    if (item) addItemBefore(itemId, item.depth);
  });
  document.getElementById("ctx-add-below").addEventListener("click", () => {
    const itemId = state.ctxItemId;
    const item = state.currentItems.find((it) => it.id === itemId);
    hideContextMenu();
    if (item) {
      const { afterId, depth } = newItemSlotBelow(item);
      addItemAfter(afterId, depth);
    }
  });

  itemMenuEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".item-menu-btn");
    if (!btn || !itemMenuFor) return;
    e.stopPropagation();
    const act = btn.dataset.act;
    const id = itemMenuFor;
    hideItemMenu();
    if (act === "move") {
      enterReorderMode(id, true);  // include hierarchy — matches desktop drag default
    } else if (act === "delete") {
      deleteItem(id);
    } else if (act === "copy") {
      const it = state.currentItems.find((x) => x.id === id);
      if (it) navigator.clipboard?.writeText(it.text || "").catch(() => {});
    } else if (act === "add") {
      enterAddMode(id);
    }
  });

  // Dismiss the popover on any outside tap. Register in the CAPTURE phase so
  // item text click handlers (which stopPropagation in the bubble phase) can't
  // hide outside taps from us. Anchor clicks set up the popover separately
  // (their target check below excludes them so we don't close-then-reopen).
  document.addEventListener("click", (e) => {
    if (itemMenuEl.classList.contains("hidden")) return;
    if (e.target.closest("#item-menu")) return;
    if (e.target.closest(".item-menu-btn-anchor")) return;
    hideItemMenu();
  }, true);
}
