import { selectedIds, state } from "./state.js";
import { api, itemsEl, listIndex, listTitle } from "./core.js";
import { loadLists, refreshItems } from "./lists.js";
import { applySelectionStyles, getChildRange, handleSelectionClick } from "./selection.js";
import { renderItems } from "./items.js";
import { onMutationFailed, scheduleSyncFromServer, settleMutation } from "./mutations.js";
import { hasActiveFilters } from "./filters.js";
import { renderTagPane } from "./tags.js";

// -------------------------------------------------------------------
// Drag and drop
// -------------------------------------------------------------------

export const DRAG_THRESHOLD = 5;

export function onItemMouseDown(e, itemId, isTextClick = false) {
  // If the text input is already focused (i.e. the user is mid-edit) and
  // they're clicking back inside that same input, this click is for native
  // text selection — not item drag. Bail before installing the move/up
  // listeners so the browser handles cursor placement and selection
  // extension naturally. To start an item drag, click on a non-text part
  // of the row (or click outside first to defocus the input).
  if (isTextClick && document.activeElement === e.target) {
    return;
  }
  const startX = e.clientX;
  const startY = e.clientY;
  const ctrlKey = e.ctrlKey;
  let started = false;

  function onMove(me) {
    const dx = me.clientX - startX;
    const dy = me.clientY - startY;
    if (!started && Math.sqrt(dx * dx + dy * dy) >= DRAG_THRESHOLD) {
      started = true;
      // Suppress text selection during drag
      document.body.style.userSelect = "none";
      window.getSelection()?.removeAllRanges();
      // Blur any focused text input so edits save
      if (document.activeElement?.classList?.contains("item-text")) {
        document.activeElement.blur();
      }
      startDrag(me, itemId, startY, ctrlKey);
    }
    if (started && state.dragState) {
      onDragMove(me);
    }
  }

  function onUp(ue) {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    if (started) {
      document.body.style.userSelect = "";
      onDragEnd();
    } else if (isTextClick && !ue.shiftKey && !ue.ctrlKey && !ue.altKey) {
      // If the item is already the only selected one, selection isn't changing
      // — skip the re-render / style pass so we don't clobber the native text
      // selection created by double-click (word) or triple-click (line).
      if (selectedIds.size === 1 && selectedIds.has(itemId)) {
        state.lastSelectedId = itemId;
        return;
      }
      selectedIds.clear();
      selectedIds.add(itemId);
      state.lastSelectedId = itemId;
      if (hasActiveFilters()) {
        // Preserve cursor position across the re-render so the user's click
        // position in the new input isn't lost.
        const oldInput = itemsEl.querySelector(`.item[data-id="${itemId}"] .item-text`);
        const cursorPos = oldInput && oldInput.selectionStart != null ? oldInput.selectionStart : null;
        renderItems();
        const newInput = itemsEl.querySelector(`.item[data-id="${itemId}"] .item-text`);
        if (newInput) {
          newInput.focus({ preventScroll: true });
          if (cursorPos != null && newInput.setSelectionRange) {
            newInput.setSelectionRange(cursorPos, cursorPos);
          }
        }
      } else {
        applySelectionStyles();
      }
    } else {
      handleSelectionClick(itemId, ue.shiftKey, ue.ctrlKey, ue.altKey);
    }
  }

  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function startDrag(e, itemId, startY, ctrlKey) {
  const sourceEl = itemsEl.querySelector(`.item[data-id="${itemId}"]`);
  if (!sourceEl) return;

  const rect = sourceEl.getBoundingClientRect();

  let blockIds;
  let useFullReorder = false;

  if (selectedIds.size > 1 && selectedIds.has(itemId)) {
    // Drag selection: consolidate selected items at the dragged item's position.
    // Multi-select drag is intentional — the user picked exactly these items —
    // so it never auto-expands to include hidden descendants.
    blockIds = new Set(selectedIds);
    useFullReorder = true;
    // Pull selected items out, preserving their relative order
    const selected = state.currentItems.filter((it) => blockIds.has(it.id));
    const rest = state.currentItems.filter((it) => !blockIds.has(it.id));
    // Find where the dragged item would be among the remaining items
    const dragIdx = state.currentItems.findIndex((it) => it.id === itemId);
    // Count how many non-selected items come before the drag point
    let insertAt = 0;
    for (let i = 0; i < dragIdx; i++) {
      if (!blockIds.has(state.currentItems[i].id)) insertAt++;
    }
    rest.splice(insertAt, 0, ...selected);
    state.currentItems = rest;
  } else if (ctrlKey) {
    // Ctrl+drag: precise mode — just this one item, leave any descendants
    // (visible or hidden) in place. Use this when you really do want to
    // peel a single item out of a hierarchy.
    blockIds = new Set([itemId]);
  } else {
    // Default: drag with the full subtree. Safer than dragging a parent
    // alone, because hidden descendants (filtered out or just collapsed)
    // would otherwise get orphaned at the source position.
    const dataIdx = state.currentItems.findIndex((it) => it.id === itemId);
    const [, end] = getChildRange(dataIdx);
    blockIds = new Set(state.currentItems.slice(dataIdx, end).map((it) => it.id));
  }

  const blockSize = blockIds.size;

  // Create ghost
  const ghost = document.createElement("div");
  ghost.className = "drag-ghost";
  ghost.style.width = rect.width + "px";
  const label = sourceEl.querySelector(".item-text")?.value || "";
  ghost.textContent = blockSize > 1 ? `${label} (+${blockSize - 1})` : label;
  const depth = parseInt(sourceEl.dataset.depth) || 0;
  ghost.style.paddingLeft = (depth * 1.8 + 0.3) + "rem";
  ghost.style.left = rect.left + "px";
  ghost.style.top = rect.top + "px";
  document.body.appendChild(ghost);

  markDragSource(blockIds);

  // Re-render to show consolidated positions
  if (useFullReorder) renderItems();

  state.dragState = {
    itemId,
    ghost,
    blockIds,
    blockSize,
    useFullReorder,
    offsetX: e.clientX - rect.left,
    offsetY: startY - rect.top,
    itemHeight: state.ITEM_HEIGHT,
    currentVisibleIdx: getVisibleIndex(itemId),
    sourceListId: state.currentListId,
    crossListTarget: null,
    hoverListId: null,
    hoverTimer: null,
    switchedList: false,
    draggedItems: null,
  };

  markDragSource(blockIds);
}

function getVisibleIndex(itemId) {
  for (let i = 0; i < state.visibleList.length; i++) {
    if (state.visibleList[i].item.id === itemId) return i;
  }
  return -1;
}

function getDataIndexOfVisibleRow(visibleRow) {
  if (visibleRow >= 0 && visibleRow < state.visibleList.length) {
    return state.visibleList[visibleRow].dataIdx;
  }
  return state.currentItems.length;
}

function markDragSource(blockIds) {
  for (const id of blockIds) {
    const el = itemsEl.querySelector(`.item[data-id="${id}"]`);
    if (el) el.classList.add("drag-source");
  }
}

function clearDragSource(blockIds) {
  for (const id of blockIds) {
    const el = itemsEl.querySelector(`.item[data-id="${id}"]`);
    if (el) el.classList.remove("drag-source");
  }
}

function getListEntryUnderMouse(e) {
  const el = document.elementFromPoint(e.clientX, e.clientY);
  if (!el) return null;
  const li = el.closest("#list-index li");
  return li;
}

function clearSidebarHighlight() {
  listIndex.querySelectorAll("li.drag-target").forEach((el) => el.classList.remove("drag-target"));
}

// Drag-edge auto-scroll. Quadratic ramp from 0 at the outer zone edge to
// AUTO_SCROLL_MAX_SPEED at the very container edge. Uses requestAnimationFrame
// so it works even when the mouse is stationary inside the hot zone, and
// re-fires onDragMove with the saved mouse position each tick so the drop
// indicator stays accurate as items slide under the cursor.
const AUTO_SCROLL_ZONE = 60;        // px from container edge
const AUTO_SCROLL_MAX_SPEED = 700;  // px/sec at the very edge
let _autoScrollFrame = null;
let _autoScrollLastTs = 0;

function updateAutoScroll(clientY) {
  if (!state.dragState) { stopAutoScroll(); return; }
  const container = document.getElementById("items-container");
  const rect = container.getBoundingClientRect();
  const distTop = clientY - rect.top;
  const distBottom = rect.bottom - clientY;
  let speed = 0;
  if (distTop < AUTO_SCROLL_ZONE) {
    const t = 1 - Math.max(0, distTop) / AUTO_SCROLL_ZONE;
    speed = -AUTO_SCROLL_MAX_SPEED * t * t;
  } else if (distBottom < AUTO_SCROLL_ZONE) {
    const t = 1 - Math.max(0, distBottom) / AUTO_SCROLL_ZONE;
    speed = AUTO_SCROLL_MAX_SPEED * t * t;
  }
  state.dragState.autoScrollSpeed = speed;
  // Kick off the loop only if it isn't already running. _autoScrollFrame
  // stays non-null for the entire life of the loop (including inside the
  // tick), so this guard prevents scheduling duplicate, self-multiplying
  // rAF chains.
  if (speed !== 0 && _autoScrollFrame == null) {
    _autoScrollLastTs = performance.now();
    _autoScrollFrame = requestAnimationFrame(autoScrollTick);
  }
}

function autoScrollTick(ts) {
  // NB: do NOT null _autoScrollFrame here. The tick calls onDragMove below,
  // which calls updateAutoScroll; if the handle were null at that point,
  // updateAutoScroll would schedule a second loop, and each tick would spawn
  // two — an exponential rAF explosion. Keeping the handle non-null until we
  // re-arm (or stop) at the end guarantees exactly one loop.
  if (!state.dragState || !state.dragState.autoScrollSpeed) {
    _autoScrollFrame = null;
    return;
  }
  // Clamp dt so a backgrounded tab returning doesn't jump the scroll
  const dt = Math.min(0.05, (ts - _autoScrollLastTs) / 1000);
  _autoScrollLastTs = ts;
  const container = document.getElementById("items-container");
  const maxScroll = container.scrollHeight - container.clientHeight;
  const before = container.scrollTop;
  container.scrollTop = Math.max(0, Math.min(maxScroll, before + state.dragState.autoScrollSpeed * dt));
  if (container.scrollTop !== before && state.dragState.lastMouseClientY != null) {
    // Re-run drop tracking with new scroll position — synthesize an event
    // from the saved mouse coordinates so the indicator follows correctly.
    onDragMove({ clientX: state.dragState.lastMouseClientX, clientY: state.dragState.lastMouseClientY });
  }
  if (state.dragState && state.dragState.autoScrollSpeed !== 0) {
    _autoScrollFrame = requestAnimationFrame(autoScrollTick);
  } else {
    _autoScrollFrame = null;
  }
}

function stopAutoScroll() {
  if (_autoScrollFrame != null) {
    cancelAnimationFrame(_autoScrollFrame);
    _autoScrollFrame = null;
  }
}

function onDragMove(e) {
  if (!state.dragState) return;
  const { ghost, itemId, blockIds, blockSize, offsetY, itemHeight } = state.dragState;

  // Save mouse position so auto-scroll ticks can re-run drop tracking
  // with the current cursor location even when the mouse is stationary.
  state.dragState.lastMouseClientX = e.clientX;
  state.dragState.lastMouseClientY = e.clientY;

  // Move ghost to follow mouse
  ghost.style.left = (e.clientX - state.dragState.offsetX) + "px";
  ghost.style.top = (e.clientY - offsetY) + "px";

  // Check if mouse is over sidebar list
  const targetListEntry = getListEntryUnderMouse(e);
  clearSidebarHighlight();

  if (targetListEntry && targetListEntry.dataset.id !== state.dragState.sourceListId) {
    targetListEntry.classList.add("drag-target");
    state.dragState.crossListTarget = targetListEntry.dataset.id;
    // Suppress auto-scroll while hovering the sidebar — the gesture is
    // about switching lists, not scrolling the source.
    state.dragState.autoScrollSpeed = 0;

    // Hover-to-switch: start timer to switch to hovered list
    if (state.dragState.hoverListId !== targetListEntry.dataset.id) {
      state.dragState.hoverListId = targetListEntry.dataset.id;
      if (state.dragState.hoverTimer) clearTimeout(state.dragState.hoverTimer);
      state.dragState.hoverTimer = setTimeout(() => {
        switchDuringDrag(state.dragState.hoverListId);
      }, 1000);
    }
    return;
  }

  // Not over sidebar — clear hover timer
  if (state.dragState.hoverTimer) { clearTimeout(state.dragState.hoverTimer); state.dragState.hoverTimer = null; }
  state.dragState.hoverListId = null;
  state.dragState.crossListTarget = null;

  updateAutoScroll(e.clientY);

  // Live rect each move: caching itemsEl's rect at drag start bakes in the
  // drag-start scrollTop, which is then double-counted when we add scrollTop.
  const liveItemsRect = itemsEl.getBoundingClientRect();
  const relY = e.clientY - liveItemsRect.top;
  let targetRow = Math.round(relY / itemHeight);
  targetRow = Math.max(0, Math.min(targetRow, state.visibleList.length));

  if (targetRow === state.dragState.currentVisibleIdx) return;

  const srcDataIdx = state.currentItems.findIndex((it) => it.id === itemId);
  const destDataIdx = getDataIndexOfVisibleRow(targetRow);
  if (srcDataIdx === -1 || srcDataIdx === destDataIdx) return;

  const block = state.currentItems.splice(srcDataIdx, blockSize);
  const insertIdx = destDataIdx > srcDataIdx ? destDataIdx - blockSize : destDataIdx;
  state.currentItems.splice(Math.max(0, insertIdx), 0, ...block);

  state.dragState.currentVisibleIdx = targetRow;
  // Preserve scrollTop across the render. A reorder that moves the dragged
  // item under a collapsed parent shrinks visibleList, which shrinks the
  // scroll container's content height. The browser then clamps scrollTop
  // downward to fit — fighting auto-scroll in a visible feedback loop.
  // Snapshot before the render and re-apply if the browser shifted us.
  const scrollContainer = document.getElementById("items-container");
  const preservedScroll = scrollContainer.scrollTop;
  renderItems();
  if (scrollContainer.scrollTop !== preservedScroll) {
    scrollContainer.scrollTop = preservedScroll;
  }
  markDragSource(blockIds);
}

async function switchDuringDrag(destListId) {
  if (!state.dragState) return;
  // Remember source list so we can move items on drop
  state.dragState.switchedList = true;

  // Remove dragged items from current display
  const { blockIds } = state.dragState;
  state.dragState.draggedItems = state.currentItems.filter((it) => blockIds.has(it.id));
  state.currentItems = state.currentItems.filter((it) => !blockIds.has(it.id));

  // Switch to destination list
  const data = await api(`/lists/${destListId}`);
  if (!data || data.error || !state.dragState) return;

  state.currentListId = destListId;
  state.currentItems = data.items;
  state.currentTags = data.tags || [];
  listTitle.textContent = data.name;

  // Insert dragged items at top temporarily
  state.currentItems.unshift(...state.dragState.draggedItems);
  state.dragState.blockSize = state.dragState.draggedItems.length;
  state.dragState.currentVisibleIdx = 0;

  renderItems();
  renderTagPane();
  listIndex.querySelectorAll("li").forEach((li) => {
    li.classList.toggle("active", li.dataset.id === destListId);
  });
  clearSidebarHighlight();

  markDragSource(blockIds);
}

function onDragEnd() {
  if (!state.dragState) return;
  document.removeEventListener("mousemove", onDragMove);
  document.removeEventListener("mouseup", onDragEnd);
  stopAutoScroll();

  const { itemId, blockIds, blockSize, useFullReorder, ghost, sourceListId, crossListTarget, switchedList } = state.dragState;
  ghost.remove();
  clearSidebarHighlight();
  if (state.dragState.hoverTimer) clearTimeout(state.dragState.hoverTimer);

  clearDragSource(blockIds);

  const itemIds = [...blockIds];
  state.dragState = null;

  if (crossListTarget && !switchedList) {
    // Simple drop on sidebar: move to top of destination list
    state.currentItems = state.currentItems.filter((it) => !blockIds.has(it.id));
    renderItems();
    api(`/lists/${crossListTarget}/items/move-from`, {
      method: "POST",
      body: { source_list_id: sourceListId, item_ids: itemIds, index: 0 },
    }).then(() => {
      scheduleSyncFromServer();
    }).catch(() => refreshItems());
  } else if (switchedList || state.currentListId !== sourceListId) {
    // Dropped within switched list — commit the cross-list move at current position
    const finalIdx = state.currentItems.findIndex((it) => it.id === itemId);
    // Remove dragged items from display (server will add them)
    state.currentItems = state.currentItems.filter((it) => !blockIds.has(it.id));
    renderItems();
    api(`/lists/${state.currentListId}/items/move-from`, {
      method: "POST",
      body: { source_list_id: sourceListId, item_ids: itemIds, index: Math.max(0, finalIdx) },
    }).then(() => {
      refreshItems();
      loadLists();
    }).catch(() => refreshItems());
  } else {
    // Normal within-list reorder
    let body;
    if (useFullReorder) {
      body = { order: state.currentItems.map((it) => it.id) };
    } else {
      const finalIdx = state.currentItems.findIndex((it) => it.id === itemId);
      body = { item_id: itemId, index: finalIdx, count: blockSize };
    }
    api(`/lists/${state.currentListId}/items/reorder`, {
      method: "POST",
      body,
    }).then(settleMutation, onMutationFailed);
  }
}

