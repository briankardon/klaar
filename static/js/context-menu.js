import { selectedIds, state } from "./state.js";
import {
  addTagToItem, api, friendlyDate, itemHasTag, itemsEl, itemTagValue, mobileQuery,
  removeTagFromItemData, setTagValue, spreadTagValueToSelection,
} from "./core.js";
import { applySelectionStyles, getChildRange, getVisibleItemIds } from "./selection.js";
import { MAX_DEPTH, renderItems } from "./items.js";
import { onMutationFailed, settleMutation, updateItem } from "./mutations.js";
import { hideListContextMenu } from "./list-menu.js";
import { itemsContainer } from "./mobile.js";
import { panelBackdrop } from "./shell.js";

// -------------------------------------------------------------------
// Context menu
// -------------------------------------------------------------------

export const ctxMenu = document.getElementById("context-menu");
const ctxHeader = document.getElementById("context-menu-header");
const ctxDelete = document.getElementById("ctx-delete");
const ctxCopy = document.getElementById("ctx-copy");
const ctxTags = document.getElementById("ctx-tags");
let ctxHierarchy = false;

export function showContextMenu(e, itemId, hierarchy) {
  e.preventDefault();
  hideListContextMenu();
  state.ctxItemId = itemId;
  ctxHierarchy = hierarchy;

  const item = state.currentItems.find((it) => it.id === itemId);
  if (!item) return;

  updateContextMenuActions(item, hierarchy);

  // Tag checklist. The tick marks describe every item the menu acts on.
  const targets = contextMenuTargets(item, hierarchy);
  ctxTags.innerHTML = "";
  for (const tagDef of state.currentTags) {
    ctxTags.appendChild(buildContextTagRow(item, tagDef, hierarchy, targets));
  }

  ctxMenu.classList.remove("hidden");
  ctxMenu.classList.remove("peek");
  positionContextMenu(e, itemId);
}

// The items a context-menu action applies to: the item's whole subtree when
// opened in hierarchy mode (Ctrl+right-click), the current multi-selection
// when the item is part of one, otherwise just the item.
function contextMenuTargets(item, hierarchy) {
  if (hierarchy) {
    const [start, end] = getChildRange(state.currentItems.indexOf(item));
    return [item, ...state.currentItems.slice(start, end)];
  }
  if (selectedIds.size > 1 && selectedIds.has(item.id)) {
    return state.currentItems.filter((it) => selectedIds.has(it.id));
  }
  return [item];
}

// Header text, and the labels / availability of the fixed menu entries.
function updateContextMenuActions(item, hierarchy) {
  const multiSel = selectedIds.size > 1 && selectedIds.has(item.id);
  ctxHeader.textContent = multiSel ? `${selectedIds.size} items selected` : (item.text || "(empty)");
  ctxDelete.textContent = multiSel ? `Delete ${selectedIds.size} items` : hierarchy ? "Delete hierarchy" : "Delete";
  ctxCopy.textContent = multiSel ? `Copy ${selectedIds.size} items` : hierarchy ? "Copy hierarchy" : "Copy to clipboard";

  // "Visit link" is enabled when the text contains a URL.
  const urlMatch = item.text.match(/https?:\/\/[^\s]+/);
  const ctxLink = document.getElementById("ctx-link");
  ctxLink.classList.toggle("disabled", !urlMatch);
  ctxLink.dataset.url = urlMatch ? urlMatch[0] : "";

  // Indent/Outdent
  const ctxIndent = document.getElementById("ctx-indent");
  const ctxOutdent = document.getElementById("ctx-outdent");
  ctxIndent.style.display = hierarchy ? "none" : "";
  ctxOutdent.style.display = hierarchy ? "none" : "";
  if (!hierarchy) {
    ctxIndent.classList.toggle("disabled", item.depth >= MAX_DEPTH);
    ctxOutdent.classList.toggle("disabled", item.depth <= 0);
  }

  // Select to here (only when there's already a selection to extend from)
  const showSelectTo = state.lastSelectedId && state.lastSelectedId !== item.id;
  document.getElementById("ctx-select-to").style.display = showSelectTo ? "" : "none";
}

// One row of the tag checklist: tick, colour dot, name and — when the tag is
// on this single item — its value editor and date-picker button.
function buildContextTagRow(item, tagDef, hierarchy, targets) {
  const row = document.createElement("div");
  row.className = "context-menu-tag";

  // ✓ = every target has the tag, – = some do, blank = none.
  const check = document.createElement("span");
  check.className = "ctx-tag-check";
  const have = targets.filter((it) => itemHasTag(it, tagDef.id)).length;
  check.textContent = have === targets.length ? "✓" : have > 0 ? "–" : "";

  const dot = document.createElement("span");
  dot.className = "ctx-tag-dot";
  dot.style.background = tagDef.color;

  const name = document.createElement("span");
  name.textContent = tagDef.name;

  row.append(check, dot, name);
  if (!hierarchy && itemHasTag(item, tagDef.id)) {
    row.append(...buildContextTagValueControls(item, tagDef));
  }

  row.addEventListener("click", () => {
    if (hierarchy) {
      toggleTagOnContextHierarchy(tagDef.id);
    } else {
      toggleTagOnContextItem(tagDef.id);
    }
  });
  return row;
}

// Store a new value for `tagDef` on `item`, spread it across the selection
// (spreadMode: null = this item only, "overwrite", or "fillBlanks"), save,
// and rebuild the menu so it shows the result.
function commitContextTagValue(item, tagDef, newVal, spreadMode) {
  setTagValue(item, tagDef.id, newVal);
  spreadTagValueToSelection(item.id, tagDef.id, newVal, spreadMode);
  updateItem(item.id, { tags: [...item.tags] });
  showContextMenuForCurrentItem();
}

// The value label (click to edit as text, or to pick a date if it already
// holds one) and the date-picker button for a tag that is on the item.
function buildContextTagValueControls(item, tagDef) {
  const tagVal = itemTagValue(item, tagDef.id);

  const dateBtn = document.createElement("button");
  dateBtn.className = "ctx-tag-date-btn";
  dateBtn.textContent = "\u{1F4C5}";
  dateBtn.title = "Pick date";
  dateBtn.addEventListener("click", (de) => {
    de.stopPropagation();
    openContextTagDatePicker(item, tagDef, tagVal);
  });

  const valSpan = document.createElement("span");
  valSpan.className = "ctx-tag-value";
  valSpan.textContent = friendlyDate(tagVal) ?? tagVal ?? "set value";
  if (!tagVal) valSpan.style.opacity = "0.4";
  valSpan.addEventListener("click", (ve) => {
    ve.stopPropagation();
    // If the value already looks like a date, jump straight to the date picker
    if (friendlyDate(tagVal)) {
      dateBtn.click();
      return;
    }
    editContextTagValueInline(item, tagDef, tagVal, valSpan);
  });

  return [valSpan, dateBtn];
}

// Swap the value label for a text input. Enter commits and overwrites the
// tag's value across the selection, Shift+Enter fills only blanks, blur
// commits to this item alone, Escape abandons the edit.
function editContextTagValueInline(item, tagDef, tagVal, valSpan) {
  const valInp = document.createElement("input");
  valInp.type = "text";
  valInp.className = "ctx-tag-value-input";
  valInp.value = tagVal ?? "";
  valInp.placeholder = "value";
  valSpan.replaceWith(valInp);
  valInp.focus();
  valInp.select();
  let spreadMode = null;
  let aborted = false;
  valInp.addEventListener("blur", () => {
    if (aborted) { showContextMenuForCurrentItem(); return; }
    const newVal = valInp.value.trim() === "" ? null : valInp.value.trim();
    commitContextTagValue(item, tagDef, newVal, spreadMode);
  });
  valInp.addEventListener("keydown", (ke) => {
    if (ke.key === "Enter") { ke.preventDefault(); spreadMode = ke.shiftKey ? "fillBlanks" : "overwrite"; valInp.blur(); }
    if (ke.key === "Escape") { ke.preventDefault(); aborted = true; valInp.blur(); }
    ke.stopPropagation();
  });
  valInp.addEventListener("click", (ce) => ce.stopPropagation());
}

// Open the browser's native date picker via a throwaway invisible input
// (16px font so iOS doesn't zoom). Picking a date is an explicit commit, so
// it overwrites across the selection like Enter does.
function openContextTagDatePicker(item, tagDef, tagVal) {
  const picker = document.createElement("input");
  picker.type = "date";
  picker.style.position = "fixed";
  picker.style.opacity = "0";
  picker.style.pointerEvents = "none";
  picker.style.fontSize = "16px";
  document.body.appendChild(picker);
  if (tagVal) {
    try { picker.value = new Date(tagVal).toISOString().slice(0, 10); } catch (e) {}
  }
  picker.addEventListener("change", () => {
    if (picker.value) commitContextTagValue(item, tagDef, picker.value, "overwrite");
    picker.remove();
  });
  picker.addEventListener("blur", () => setTimeout(() => { if (document.body.contains(picker)) picker.remove(); }, 200));
  picker.focus();
  try { picker.showPicker(); } catch (e) {}
}

// Mobile: a bottom sheet (CSS positions it), with the item scrolled clear of
// it. Desktop: at the pointer, nudged to stay inside the window.
function positionContextMenu(e, itemId) {
  if (mobileQuery.matches) {
    ctxMenu.style.left = "";
    ctxMenu.style.top = "";
    // Visual backdrop only
    panelBackdrop.style.pointerEvents = "none";
    panelBackdrop.classList.add("active");
    const itemEl = itemsEl.querySelector(`.item[data-id="${itemId}"]`);
    if (itemEl) {
      const menuTop = window.innerHeight - ctxMenu.getBoundingClientRect().height;
      const itemRect = itemEl.getBoundingClientRect();
      if (itemRect.bottom > menuTop) {
        itemsContainer.scrollBy({ top: itemRect.bottom - menuTop + 10, behavior: "smooth" });
      }
    }
    return;
  }
  const menuRect = ctxMenu.getBoundingClientRect();
  let x = e.clientX;
  let y = e.clientY;
  if (x + menuRect.width > window.innerWidth) x = window.innerWidth - menuRect.width - 5;
  if (y + menuRect.height > window.innerHeight) y = window.innerHeight - menuRect.height - 5;
  ctxMenu.style.left = x + "px";
  ctxMenu.style.top = y + "px";
}

export function hideContextMenu() {
  ctxMenu.classList.add("hidden");
  ctxMenu.classList.remove("peek");
  if (mobileQuery.matches) {
    panelBackdrop.classList.remove("active");
    panelBackdrop.style.pointerEvents = "";
  }
  state.ctxItemId = null;
}

function isTextTruncated(itemId) {
  const el = itemsEl.querySelector(`.item[data-id="${itemId}"] .item-text`);
  if (!el) return false;
  return el.scrollWidth > el.clientWidth + 1;
}

export function showPeek(itemId) {
  if (!mobileQuery.matches) return;
  const item = state.currentItems.find((it) => it.id === itemId);
  if (!item) return;

  const multiSel = selectedIds.size > 1;
  if (multiSel) {
    ctxHeader.textContent = `${selectedIds.size} items selected`;
  } else {
    if (!isTextTruncated(itemId)) {
      hideContextMenu();
      return;
    }
    ctxHeader.textContent = item.text || "(empty)";
  }

  state.ctxItemId = itemId;
  ctxHierarchy = false;
  ctxMenu.classList.remove("hidden");
  ctxMenu.classList.add("peek");
  ctxMenu.style.left = "";
  ctxMenu.style.top = "";
  // No backdrop — peek is non-modal
  panelBackdrop.classList.remove("active");
  panelBackdrop.style.pointerEvents = "";
}

function toggleTagOnContextItem(tagId) {
  const item = state.currentItems.find((it) => it.id === state.ctxItemId);
  if (!item) return;
  // If multiple items are selected and the context target is one of them,
  // apply the toggle across the whole selection.
  if (selectedIds.size > 1 && selectedIds.has(state.ctxItemId)) {
    const block = state.currentItems.filter((it) => selectedIds.has(it.id));
    const allHave = block.every((it) => itemHasTag(it, tagId));
    const updates = [];
    for (const it of block) {
      if (allHave) removeTagFromItemData(it, tagId);
      else addTagToItem(it, tagId);
      updates.push({ id: it.id, tags: [...it.tags] });
    }
    renderItems();
    api(`/lists/${state.currentListId}/items`, {
      method: "PATCH",
      body: { updates },
    }).then(settleMutation, onMutationFailed);
    showContextMenuForCurrentItem();
    return;
  }
  if (itemHasTag(item, tagId)) {
    removeTagFromItemData(item, tagId);
  } else {
    addTagToItem(item, tagId);
  }
  renderItems();
  api(`/lists/${state.currentListId}/items/${state.ctxItemId}`, {
    method: "PATCH",
    body: { tags: item.tags },
  }).then(settleMutation, onMutationFailed);
  showContextMenuForCurrentItem();
}

function toggleTagOnContextHierarchy(tagId) {
  const item = state.currentItems.find((it) => it.id === state.ctxItemId);
  if (!item) return;
  const dataIdx = state.currentItems.indexOf(item);
  const [start, end] = getChildRange(dataIdx);
  const block = [item, ...state.currentItems.slice(start, end)];
  const allHave = block.every((it) => itemHasTag(it, tagId));
  const updates = [];
  for (const it of block) {
    if (allHave) {
      removeTagFromItemData(it, tagId);
    } else {
      addTagToItem(it, tagId);
    }
    updates.push({ id: it.id, tags: [...it.tags] });
  }
  renderItems();
  api(`/lists/${state.currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
  showContextMenuForCurrentItem();
}

function showContextMenuForCurrentItem() {
  // Re-show the menu at its current position to refresh tag checks
  if (!state.ctxItemId) return;
  const rect = ctxMenu.getBoundingClientRect();
  const fakeEvent = { preventDefault() {}, clientX: rect.left, clientY: rect.top };
  showContextMenu(fakeEvent, state.ctxItemId, ctxHierarchy);
}

const ctxGather = document.getElementById("ctx-gather");

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  // Tap on the peek opens the full context menu
  (function setupPeekTap() {
    if (!ctxMenu) return;
    ctxMenu.addEventListener("click", (e) => {
      if (!ctxMenu.classList.contains("peek")) return;
      if (!state.ctxItemId) return;
      e.stopPropagation();
      const fakeEvent = { preventDefault() {}, clientX: 0, clientY: 0 };
      showContextMenu(fakeEvent, state.ctxItemId, false);
    });
  })();

  ctxDelete.addEventListener("click", () => {
    if (!state.ctxItemId) return;
    let ids;
    if (selectedIds.size > 1 && selectedIds.has(state.ctxItemId)) {
      ids = new Set(selectedIds);
    } else if (ctxHierarchy) {
      const item = state.currentItems.find((it) => it.id === state.ctxItemId);
      if (!item) return;
      const dataIdx = state.currentItems.indexOf(item);
      const [start, end] = getChildRange(dataIdx);
      ids = new Set([item.id, ...state.currentItems.slice(start, end).map((it) => it.id)]);
    } else {
      ids = new Set([state.ctxItemId]);
    }
    state.currentItems = state.currentItems.filter((it) => !ids.has(it.id));
    selectedIds.clear();
    renderItems();
    api(`/lists/${state.currentListId}/items/bulk-delete`, {
      method: "POST",
      body: { item_ids: [...ids] },
    }).then(settleMutation, onMutationFailed);
    hideContextMenu();
  });

  ctxCopy.addEventListener("click", async () => {
    if (!state.ctxItemId) return;
    let items;
    if (selectedIds.size > 1 && selectedIds.has(state.ctxItemId)) {
      // Copy all selected items in their list order
      items = state.currentItems.filter((it) => selectedIds.has(it.id));
    } else if (ctxHierarchy) {
      const item = state.currentItems.find((it) => it.id === state.ctxItemId);
      if (!item) return;
      const dataIdx = state.currentItems.indexOf(item);
      const [start, end] = getChildRange(dataIdx);
      items = [item, ...state.currentItems.slice(start, end)];
    } else {
      const item = state.currentItems.find((it) => it.id === state.ctxItemId);
      if (!item) return;
      items = [item];
    }
    const baseDepth = items[0].depth;
    const lines = items.map((it) => {
      const indent = "  ".repeat(Math.max(0, it.depth - baseDepth));
      const checkbox = it.done ? "[x]" : "[ ]";
      return `${indent}- ${checkbox} ${it.text}`;
    });
    await navigator.clipboard.writeText(lines.join("\n"));
    hideContextMenu();
  });

  document.getElementById("ctx-link").addEventListener("click", () => {
    const url = document.getElementById("ctx-link").dataset.url;
    if (url) {
      window.open(url, "_blank", "noopener");
      hideContextMenu();
    }
  });

  ctxGather.addEventListener("click", () => {
    if (!state.ctxItemId) return;
    const target = state.currentItems.find((it) => it.id === state.ctxItemId);
    if (!target) return;
    const targetIdx = state.currentItems.indexOf(target);
    const targetName = target.text.trim().toLowerCase();
    const targetDepth = target.depth;

    // Determine search scope
    let scopeStart = 0;
    let scopeEnd = state.currentItems.length;
    if (targetDepth > 0) {
      // Find parent's hierarchy bounds
      for (let i = targetIdx - 1; i >= 0; i--) {
        if (state.currentItems[i].depth < targetDepth) {
          scopeStart = i + 1;
          break;
        }
      }
      const parentIdx = scopeStart - 1;
      if (parentIdx >= 0) {
        const [, pEnd] = getChildRange(parentIdx);
        scopeEnd = pEnd;
      }
    }

    // Find matching items at the same depth within scope
    const matchIndices = [];
    for (let i = scopeStart; i < scopeEnd; i++) {
      if (i === targetIdx) continue;
      if (state.currentItems[i].depth === targetDepth &&
          state.currentItems[i].text.trim().toLowerCase() === targetName) {
        matchIndices.push(i);
      }
    }

    if (matchIndices.length === 0) {
      hideContextMenu();
      return;
    }

    // Collect children from each match (in global order) and remove duplicates
    const childrenToGather = [];
    const indicesToRemove = new Set();
    // Process matches in reverse so indices stay valid
    for (const mi of matchIndices.slice().reverse()) {
      const [cStart, cEnd] = getChildRange(mi);
      // Collect children, adjusting depth relative to target
      for (let c = cStart; c < cEnd; c++) {
        childrenToGather.push(state.currentItems[c]);
        indicesToRemove.add(c);
      }
      // Mark the duplicate parent for removal
      indicesToRemove.add(mi);
    }

    // Sort gathered children by their original index to maintain global order
    childrenToGather.sort((a, b) => state.currentItems.indexOf(a) - state.currentItems.indexOf(b));

    // Find where to insert: after target's existing children
    const [, targetChildEnd] = getChildRange(targetIdx);

    // Remove gathered items from list
    state.currentItems = state.currentItems.filter((_, i) => !indicesToRemove.has(i));

    // Find target's new position (may have shifted after removals)
    const newTargetIdx = state.currentItems.indexOf(target);
    const [, newEnd] = getChildRange(newTargetIdx);

    // Insert gathered children after existing children
    state.currentItems.splice(newEnd, 0, ...childrenToGather);

    renderItems();
    hideContextMenu();  // (clears state.ctxItemId — hence target.id below)

    // Send gather request to server
    api(`/lists/${state.currentListId}/items/gather`, {
      method: "POST",
      body: { item_id: target.id },
    }).then(settleMutation, onMutationFailed);
  });

  document.getElementById("ctx-indent").addEventListener("click", () => {
    if (!state.ctxItemId) return;
    // Read the target before hiding: hideContextMenu() clears state.ctxItemId.
    const ids = selectedIds.size > 1 ? [...selectedIds] : [state.ctxItemId];
    hideContextMenu();
    const updates = [];
    for (const id of ids) {
      const item = state.currentItems.find(it => it.id === id);
      if (item && item.depth < 20) {
        item.depth += 1;
        updates.push({ id, depth: item.depth });
      }
    }
    if (updates.length === 0) return;
    renderItems();
    api(`/lists/${state.currentListId}/items`, {
      method: "PATCH",
      body: { updates },
    }).then(settleMutation, onMutationFailed);
  });

  document.getElementById("ctx-outdent").addEventListener("click", () => {
    if (!state.ctxItemId) return;
    // Read the target before hiding: hideContextMenu() clears state.ctxItemId.
    const ids = selectedIds.size > 1 ? [...selectedIds] : [state.ctxItemId];
    hideContextMenu();
    const updates = [];
    for (const id of ids) {
      const item = state.currentItems.find(it => it.id === id);
      if (item && item.depth > 0) {
        item.depth -= 1;
        updates.push({ id, depth: item.depth });
      }
    }
    if (updates.length === 0) return;
    renderItems();
    api(`/lists/${state.currentListId}/items`, {
      method: "PATCH",
      body: { updates },
    }).then(settleMutation, onMutationFailed);
  });

  document.getElementById("ctx-select-to").addEventListener("click", () => {
    if (!state.ctxItemId || !state.lastSelectedId) return;
    const targetId = state.ctxItemId;
    hideContextMenu();
    const visibleIds = getVisibleItemIds();
    const anchorIdx = visibleIds.indexOf(state.lastSelectedId);
    const targetIdx = visibleIds.indexOf(targetId);
    if (anchorIdx === -1 || targetIdx === -1) return;
    const from = Math.min(anchorIdx, targetIdx);
    const to = Math.max(anchorIdx, targetIdx);
    selectedIds.clear();
    for (let i = from; i <= to; i++) {
      selectedIds.add(visibleIds[i]);
    }
    applySelectionStyles();
  });

  // Close context menu on mousedown elsewhere. Capture phase + mousedown
  // (not click) so descendants can't stopPropagation us away, and so the
  // onItemMouseDown/onUp dance on desktop items — which seems to suppress
  // the subsequent click event entirely — doesn't leave the menu stuck open.
  document.addEventListener("mousedown", (e) => {
    if (ctxMenu.classList.contains("hidden")) return;
    if (!ctxMenu.contains(e.target)) {
      hideContextMenu();
    }
  }, true);
  document.addEventListener("contextmenu", (e) => {
    if (ctxMenu.classList.contains("hidden")) return;
    if (!ctxMenu.contains(e.target) && !e.target.closest(".item")) hideContextMenu();
  }, true);
}
