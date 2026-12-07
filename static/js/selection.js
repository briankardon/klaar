import { collapsedIds, selectedIds, state } from "./state.js";
import { itemsEl } from "./core.js";
import { renderItems, renderViewport, scrollToItem } from "./items.js";
import { hasActiveFilters } from "./filters.js";

// -------------------------------------------------------------------
// Collapse helpers
// -------------------------------------------------------------------

export function hasChildren(index) {
  if (index >= state.currentItems.length - 1) return false;
  return state.currentItems[index + 1].depth > state.currentItems[index].depth;
}

export function getChildRange(index) {
  // Returns [start, end) of children indices for item at index.
  const parentDepth = state.currentItems[index].depth;
  let end = index + 1;
  while (end < state.currentItems.length && state.currentItems[end].depth > parentDepth) {
    end++;
  }
  return [index + 1, end];
}

// Precompute collapse visibility in a single forward pass — O(n)
export function computeCollapseHidden() {
  const hidden = new Set();
  let hideBelow = Infinity; // depth threshold: items deeper than this are hidden
  for (let i = 0; i < state.currentItems.length; i++) {
    const d = state.currentItems[i].depth;
    if (d <= hideBelow) {
      // This item is at or above the hide threshold, so it's visible
      hideBelow = Infinity;
    }
    if (d > hideBelow) {
      hidden.add(i);
      continue;
    }
    if (collapsedIds.has(state.currentItems[i].id)) {
      hideBelow = d; // hide everything deeper than this
    }
  }
  return hidden;
}

export function toggleCollapse(itemId) {
  if (collapsedIds.has(itemId)) {
    collapsedIds.delete(itemId);
  } else {
    collapsedIds.add(itemId);
  }
  renderItems();
}

export function collapseAllAtDepth(depth) {
  // Collapse every item at the given depth that has children
  for (let i = 0; i < state.currentItems.length; i++) {
    if (state.currentItems[i].depth === depth && hasChildren(i)) {
      collapsedIds.add(state.currentItems[i].id);
    }
  }
  renderItems();
}

export function expandAllAtDepth(depth) {
  expandAllAtDepthNoRender(depth);
  renderItems();
}

export function expandAllAtDepthNoRender(depth) {
  for (let i = 0; i < state.currentItems.length; i++) {
    if (state.currentItems[i].depth === depth) {
      collapsedIds.delete(state.currentItems[i].id);
    }
  }
}

export function expandAll() {
  collapsedIds.clear();
  renderItems();
}

// -------------------------------------------------------------------
// Selection
// -------------------------------------------------------------------

export function handleSelectionClick(itemId, shiftKey, ctrlKey, altKey) {
  if (shiftKey && state.lastSelectedId) {
    // Range select: from lastSelectedId to itemId among visible items.
    // Default: also sweep in the full subtree of every item in the range,
    // so hidden descendants (collapsed or filtered) come along too —
    // otherwise a subsequent drag/delete/tag-set on the selection would
    // silently leave hidden children behind. Filtered descendants pop
    // into view via selection-trumps-filter; collapsed ones stay
    // collapsed but join the selection invisibly.
    // Ctrl+shift-click: precise mode — only the visible items in the range.
    const visibleIds = getVisibleItemIds();
    const anchorIdx = visibleIds.indexOf(state.lastSelectedId);
    const targetIdx = visibleIds.indexOf(itemId);
    if (anchorIdx !== -1 && targetIdx !== -1) {
      const from = Math.min(anchorIdx, targetIdx);
      const to = Math.max(anchorIdx, targetIdx);
      selectedIds.clear();
      for (let i = from; i <= to; i++) {
        const id = visibleIds[i];
        selectedIds.add(id);
        if (!ctrlKey) {
          const dataIdx = state.currentItems.findIndex((it) => it.id === id);
          if (dataIdx !== -1) {
            const [, end] = getChildRange(dataIdx);
            for (let k = dataIdx + 1; k < end; k++) {
              selectedIds.add(state.currentItems[k].id);
            }
          }
        }
      }
    }
  } else if (ctrlKey || altKey) {
    // Ctrl-click: toggle the clicked item's full subtree in/out of selection.
    // Alt-click: toggle just the one item (the precise version, when you
    // really do want a parent in the selection without its children).
    // For leaf items the two are indistinguishable.
    const ids = [itemId];
    if (ctrlKey && !altKey) {
      const dataIdx = state.currentItems.findIndex((it) => it.id === itemId);
      if (dataIdx !== -1) {
        const [, end] = getChildRange(dataIdx);
        for (let k = dataIdx + 1; k < end; k++) ids.push(state.currentItems[k].id);
      }
    }
    // Toggle direction is decided by the clicked item: if it's in, remove
    // the whole group; if it's out, add the whole group. This keeps the
    // intent clear when descendants are partially-already-in.
    const removing = selectedIds.has(itemId);
    for (const id of ids) {
      if (removing) selectedIds.delete(id);
      else selectedIds.add(id);
    }
    state.lastSelectedId = itemId;
  } else {
    selectedIds.clear();
    selectedIds.add(itemId);
    state.lastSelectedId = itemId;
  }
  // If we just expanded into a multi-selection, drop keyboard focus on
  // any currently-edited item-text. Editing one item while several are
  // selected isn't a real workflow, and a focused input would otherwise
  // block dragging the group via that row.
  if (selectedIds.size > 1) {
    const a = document.activeElement;
    if (a && a.classList && a.classList.contains("item-text")) {
      a.blur();
    }
  }
  if (hasActiveFilters()) {
    renderItems();
  } else {
    applySelectionStyles();
  }
}

export function getVisibleItemIds() {
  return state.visibleList.map(v => v.item.id);
}

function clearSelection() {
  selectedIds.clear();
  state.lastSelectedId = null;
  applySelectionStyles();
}

// Mobile range-extend: snap the selection to span from the far end of the
// current selection to the touched item. Long-press while a selection exists
// uses this so the user doesn't have to fiddle with multi-tap on touch.
export function extendSelectionToItem(itemId) {
  const visIds = getVisibleItemIds();
  const tgt = visIds.indexOf(itemId);
  if (tgt === -1) return false;
  const selIdxs = [...selectedIds]
    .map((id) => visIds.indexOf(id))
    .filter((i) => i !== -1)
    .sort((a, b) => a - b);
  if (selIdxs.length === 0) return false;
  // Anchor at the FARTHEST end from the press so existing selection isn't
  // discarded — extends the range out toward the touched item.
  const top = selIdxs[0], bot = selIdxs[selIdxs.length - 1];
  const anchor = tgt < top ? bot : top;
  const from = Math.min(anchor, tgt), to = Math.max(anchor, tgt);
  selectedIds.clear();
  for (let i = from; i <= to; i++) selectedIds.add(visIds[i]);
  state.lastSelectedId = visIds[tgt];
  renderItems();
  scrollToItem(itemId);
  return true;
}

// Grow-only keyboard selection: Shift+Down adds the item just below the
// current selection's bottom edge; Shift+Up adds the item just above its top.
// (No shrinking — there's no cursor/focus end to track once editing blurs.)
export function growSelectionByArrow(direction) {
  const visIds = getVisibleItemIds();
  if (!visIds.length) return;
  const idxs = [];
  for (let i = 0; i < visIds.length; i++) {
    if (selectedIds.has(visIds[i])) idxs.push(i);
  }
  let addIdx;
  if (idxs.length === 0) {
    // Nothing selected yet — seed at the edge we're growing from.
    addIdx = direction < 0 ? visIds.length - 1 : 0;
  } else {
    addIdx = direction < 0 ? idxs[0] - 1 : idxs[idxs.length - 1] + 1;
  }
  if (addIdx < 0 || addIdx >= visIds.length) return;  // already at the edge
  selectedIds.add(visIds[addIdx]);
  // Drop any editing focus so this is a pure multi-selection (and group
  // operations like Tab/Delete on the document handler take over).
  const a = document.activeElement;
  if (a && a.classList && a.classList.contains("item-text")) a.blur();
  renderItems();
  scrollToItem(visIds[addIdx]);
}

export function applySelectionStyles() {
  itemsEl.querySelectorAll(".item").forEach((el) => {
    el.classList.toggle("selected", selectedIds.has(el.dataset.id));
  });
}

function rerenderVisible() {
  if (state.visibleList.length > 0) renderViewport();
}

