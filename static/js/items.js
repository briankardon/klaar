import { collapsedIds, hiddenTagIds, selectedIds, state } from "./state.js";
import {
  _isMobile, api, collapseBar, foldGutter, friendlyDate, getCaretPixelX, itemHasTag, itemsEl,
  itemTagValue, mobileQuery, setCaretFromPixelX, setTagValue, spreadTagValueToSelection,
} from "./core.js";
import {
  applySelectionStyles, collapseAllAtDepth, computeCollapseHidden, expandAll,
  expandAllAtDepthNoRender, getChildRange, growSelectionByArrow, hasChildren, toggleCollapse,
} from "./selection.js";
import {
  addItemAfter, addItemBefore, changeDepthSelected, deleteItem, newItemSlotBelow,
  onMutationFailed, settleMutation, toggleDone, toggleDoneHierarchy, toggleDoneSelected,
  updateItem,
} from "./mutations.js";
import { computeFilterVisibility, getSortedItems, syncCompletionUI } from "./filters.js";
import { removeTagFromHierarchy, removeTagFromItemById } from "./tags.js";
import { ctxMenu, hideContextMenu, showContextMenu, showPeek } from "./context-menu.js";
import { onItemMouseDown } from "./drag.js";
import { commitReorderAt, renderAddDropZones, setupItemTouch, showItemMenu } from "./mobile.js";

// -------------------------------------------------------------------
// Items
// -------------------------------------------------------------------

export function getItemHeight() { return mobileQuery.matches ? 36 : 26; }
const RENDER_OVERSCAN = 10; // extra items above/below viewport
export const MAX_DEPTH = 20;       // must match server-side limit

function computeVisibleList() {
  const displayItems = getSortedItems();
  const filterVis = computeFilterVisibility();
  const collapseHidden = computeCollapseHidden();
  // Build O(1) lookup from item id to currentItems index
  const idToIdx = new Map();
  for (let i = 0; i < state.currentItems.length; i++) {
    idToIdx.set(state.currentItems[i].id, i);
  }
  const result = [];
  for (let i = 0; i < displayItems.length; i++) {
    const item = displayItems[i];
    const dataIdx = idToIdx.get(item.id);
    if (collapseHidden.has(dataIdx)) continue;
    if (filterVis.size > 0 && filterVis.get(dataIdx) === "hidden") continue;
    result.push({
      item,
      dataIdx,
      displayIdx: i,
      isParent: hasChildren(dataIdx),
      isCollapsed: collapsedIds.has(item.id),
      isFilterAncestor: filterVis.get(dataIdx) === "ancestor",
    });
  }
  return result;
}

export function renderItems() {
  state.visibleList = computeVisibleList();
  syncCompletionUI();
  const maxDepth = state.currentItems.reduce((m, it) => Math.max(m, it.depth), 0);
  updateCollapseBar(maxDepth);

  const totalHeight = state.visibleList.length * state.ITEM_HEIGHT;
  itemsEl.style.height = totalHeight + "px";
  itemsEl.style.position = "relative";
  foldGutter.style.minHeight = totalHeight + "px";

  renderViewport();
}

export function scrollToItem(itemId) {
  if (!itemId) return;
  const row = state.visibleList.findIndex((v) => v.item.id === itemId);
  if (row === -1) return;
  const container = document.getElementById("items-container");
  const targetTop = row * state.ITEM_HEIGHT;
  const targetBottom = targetTop + state.ITEM_HEIGHT;
  if (targetTop < container.scrollTop || targetBottom > container.scrollTop + container.clientHeight) {
    // Center the item in the viewport
    container.scrollTop = targetTop - container.clientHeight / 2 + state.ITEM_HEIGHT / 2;
  }
}

// --- Item rendering helpers (used by renderViewport) ---

function createItemCheckbox(item, displayIdx) {
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = item.done;
  cb.addEventListener("click", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      toggleDoneHierarchy(displayIdx);
    } else if (selectedIds.size > 1 && selectedIds.has(item.id)) {
      e.preventDefault();
      toggleDoneSelected();
    } else {
      toggleDone(item);
    }
  });
  return cb;
}

// --- Item text: shared pieces ---

// Enter in an item's text field: new item above (cursor at the very start of
// non-empty text) or below. Shift+Enter copies the item's tags, sans values.
function handleItemEnter(item, inp, shiftKey) {
  // On iOS, keyboard only stays open if focus() is in the user-gesture chain.
  // Create an offscreen input and focus it synchronously to hold the keyboard
  // alive while addItemAfter/Before does async work.
  if (mobileQuery.matches) {
    if (state._keyboardHolder) state._keyboardHolder.remove();
    state._keyboardHolder = document.createElement("input");
    state._keyboardHolder.style.cssText = "position:fixed;top:-9999px;opacity:0;font-size:16px;";
    document.body.appendChild(state._keyboardHolder);
    state._keyboardHolder.focus();
  }
  const copyTags = shiftKey ? item.tags.map(t => ({ id: t.id, value: null })) : null;
  if (inp.selectionStart === 0 && inp.value !== "") {
    addItemBefore(item.id, item.depth, copyTags);
  } else {
    const val = inp.value.trim();
    if (val !== item.text) {
      updateItem(item.id, { text: val });
    }
    const { afterId, depth } = newItemSlotBelow(item);
    addItemAfter(afterId, depth, copyTags);
  }
}

// Save an input's pending text edit WITHOUT re-rendering, for key handlers
// that are about to move focus or re-render themselves (updateItem() would
// re-render underneath them). Returns true if there was anything to save.
function saveItemTextQuietly(item, inp) {
  const val = inp.value.trim();
  if (val === item.text) return false;
  item.text = val;
  api(`/lists/${state.currentListId}/items/${item.id}`, {
    method: "PATCH",
    body: { text: val },
  }).then(settleMutation, onMutationFailed);
  return true;
}

function createItemTextElement(item) {
  return mobileQuery.matches ? createMobileItemText(item) : createDesktopItemText(item);
}

// --- Item text: mobile (a span; tap selects, double-tap swaps in an input) ---

// The tap-to-edit input. 16px font stops iOS zooming the page on focus.
function buildMobileItemEditor(item) {
  const inp = document.createElement("input");
  inp.type = "text";
  inp.className = "item-text";
  inp.style.fontSize = "16px";
  inp.value = item.text;
  let deleted = false;
  inp.addEventListener("blur", () => {
    if (deleted) return;
    const val = inp.value.trim();
    if (val !== item.text) {
      updateItem(item.id, { text: val });
    } else {
      renderItems();
    }
  });
  inp.addEventListener("keydown", (ke) => {
    if (ke.key === "Enter") {
      ke.preventDefault();
      handleItemEnter(item, inp, ke.shiftKey);
    }
    if ((ke.key === "Backspace" || ke.key === "Delete") && inp.value === "") {
      ke.preventDefault();
      deleted = true;
      deleteItem(item.id);
    }
  });
  return inp;
}

function createMobileItemText(item) {
  // A freshly added item opens straight into its editor.
  if (state._autoEditId === item.id) {
    state._autoEditId = null;
    const inp = buildMobileItemEditor(item);
    requestAnimationFrame(() => {
      inp.focus();
    });
    return inp;
  }

  const txt = document.createElement("span");
  txt.className = "item-text";
  txt.textContent = item.text;
  let tapTimer = null;
  txt.addEventListener("click", (e) => {
    e.stopPropagation();
    // If a swipe gesture just completed, ignore the synthesized click
    if (state._suppressNextClick) { state._suppressNextClick = false; return; }
    const fullMenuOpen = !ctxMenu.classList.contains("hidden") && !ctxMenu.classList.contains("peek");
    if (fullMenuOpen) hideContextMenu();
    if (tapTimer) {
      // Second tap within 300ms: edit.
      clearTimeout(tapTimer);
      tapTimer = null;
      const inp = buildMobileItemEditor(item);
      txt.replaceWith(inp);
      inp.focus();
      return;
    }
    // First tap: toggle this item as the sole selection.
    if (selectedIds.size === 1 && selectedIds.has(item.id)) {
      selectedIds.clear();
      state.lastSelectedId = null;
      applySelectionStyles();
      hideContextMenu();
    } else {
      selectedIds.clear();
      selectedIds.add(item.id);
      state.lastSelectedId = item.id;
      applySelectionStyles();
      showPeek(item.id);
    }
    tapTimer = setTimeout(() => { tapTimer = null; }, 300);
  });
  return txt;
}

// --- Item text: desktop (always an editable input) ---

function createDesktopItemText(item) {
  const txt = document.createElement("input");
  txt.type = "text";
  txt.value = item.text;
  txt.draggable = false;
  txt.className = "item-text";
  // Set once a key handler has already dealt with this input's text (saved
  // it, or deleted the item), so the blur that follows must not save again.
  let blurHandled = false;
  txt.addEventListener("blur", () => {
    if (blurHandled) return;
    const val = txt.value.trim();
    if (val !== item.text) {
      updateItem(item.id, { text: val });
    }
  });
  txt.addEventListener("keydown", (e) => {
    const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
    if (e.key === "Enter") {
      e.preventDefault();
      handleItemEnter(item, txt, e.shiftKey);
    } else if ((e.key === "Backspace" || e.key === "Delete") && txt.value === "") {
      e.preventDefault();
      blurHandled = true;
      deleteEmptyItemFromKeyboard(item, e.key);
    } else if (e.shiftKey && vertical) {
      // Grow the selection instead of moving the edit cursor.
      e.preventDefault();
      if (saveItemTextQuietly(item, txt)) blurHandled = true;
      // Anchor the grow on the item being edited if it isn't already selected.
      if (!selectedIds.has(item.id)) {
        selectedIds.clear();
        selectedIds.add(item.id);
        state.lastSelectedId = item.id;
      }
      growSelectionByArrow(e.key === "ArrowUp" ? -1 : 1);
    } else if (vertical || caretLeavesInput(txt, e.key)) {
      // Capture the caret's x before anything re-renders, so up/down keep
      // their column in the neighbouring item.
      const caretX = vertical ? getCaretPixelX(txt) : null;
      e.preventDefault();
      if (saveItemTextQuietly(item, txt)) blurHandled = true;
      focusNeighbourItemText(item, e.key, caretX);
    } else if (e.key === "Tab") {
      e.preventDefault();
      if (selectedIds.size > 1 && selectedIds.has(item.id)) {
        changeDepthSelected(e.shiftKey ? -1 : 1, item.id);
      } else {
        const newDepth = Math.max(0, Math.min(MAX_DEPTH, item.depth + (e.shiftKey ? -1 : 1)));
        updateItem(item.id, { depth: newDepth }, { refocusId: item.id });
      }
    }
  });
  return txt;
}

// Left arrow with the caret at the very start, or Right arrow at the very
// end (and no text selected): the caret should hop to the neighbouring item.
function caretLeavesInput(inp, key) {
  if (key === "ArrowLeft") return inp.selectionStart === 0 && inp.selectionEnd === 0;
  if (key === "ArrowRight") return inp.selectionStart === inp.value.length && inp.selectionEnd === inp.value.length;
  return false;
}

// Backspace/Delete on an empty item removes it and moves the cursor on:
// Backspace conventionally merges with previous; Delete with next.
function deleteEmptyItemFromKeyboard(item, key) {
  const rows = Array.from(itemsEl.querySelectorAll(".item"));
  const idx = rows.findIndex((el) => el.dataset.id === item.id);
  const focusId = key === "Delete"
    ? (idx >= 0 && idx < rows.length - 1 ? rows[idx + 1].dataset.id : null)
    : (idx > 0 ? rows[idx - 1].dataset.id : null);
  deleteItem(item.id);
  if (focusId) {
    const el = itemsEl.querySelector(`.item[data-id="${focusId}"] .item-text`);
    if (el) el.focus();
  }
}

// Move the text cursor from `item` to the visible row above (ArrowUp /
// ArrowLeft) or below (ArrowDown / ArrowRight), scrolling it into view.
// caretX (viewport px) keeps the column for vertical moves; otherwise the
// caret lands at the end when moving backwards and the start when forwards.
function focusNeighbourItemText(item, key, caretX) {
  const backwards = key === "ArrowUp" || key === "ArrowLeft";
  const visRow = state.visibleList.findIndex((v) => v.item.id === item.id);
  const targetRow = visRow + (backwards ? -1 : 1);
  if (targetRow < 0 || targetRow >= state.visibleList.length) return;

  const targetTop = targetRow * state.ITEM_HEIGHT;
  const container = document.getElementById("items-container");
  state._suppressScrollRender = true;
  if (targetTop < container.scrollTop) container.scrollTop = targetTop;
  if (targetTop + state.ITEM_HEIGHT > container.scrollTop + container.clientHeight) {
    container.scrollTop = targetTop + state.ITEM_HEIGHT - container.clientHeight;
  }
  renderViewport();
  const targetId = state.visibleList[targetRow].item.id;
  const el = itemsEl.querySelector(`.item[data-id="${targetId}"] .item-text`);
  if (el) {
    el.focus({ preventScroll: true });
    if (caretX != null) setCaretFromPixelX(el, caretX);
    else if (backwards) el.setSelectionRange(el.value.length, el.value.length);
    else el.setSelectionRange(0, 0);
  }
  requestAnimationFrame(() => { state._suppressScrollRender = false; });
}

export function buildTagBubbleElement(tagDef, value, options = {}) {
  const isMobile = options.mobile ?? mobileQuery.matches;
  const bubble = document.createElement("span");
  bubble.className = "tag-bubble";
  const friendly = friendlyDate(value);
  const displayVal = friendly ?? value;
  if (isMobile) {
    bubble.textContent = tagDef.name.charAt(0).toUpperCase();
    bubble.title = value != null ? `${tagDef.name}: ${value}` : tagDef.name;
  } else {
    bubble.textContent = displayVal != null ? `${tagDef.name}: ${displayVal}` : tagDef.name;
    if (friendly) bubble.dataset.rawDate = value;
  }
  bubble.style.background = tagDef.color;
  return bubble;
}

function createTagBubbles(item, displayIdx) {
  const tagsContainer = document.createElement("span");
  tagsContainer.className = "item-tags";
  for (const tagDef of state.currentTags) {
    if (!itemHasTag(item, tagDef.id)) continue;
    if (hiddenTagIds.has(tagDef.id)) continue;
    const tagId = tagDef.id;
    const tagVal = itemTagValue(item, tagId);
    const bubble = buildTagBubbleElement(tagDef, tagVal);
    let clickTimer = null;
    let editing = false;
    bubble.addEventListener("click", (e) => {
      e.stopPropagation();
      if (editing) return;
      if (e.ctrlKey) {
        removeTagFromHierarchy(displayIdx, tagId);
        return;
      }
      if (clickTimer) clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = null;
        if (!editing) removeTagFromItemById(item.id, tagId);
      }, 250);
    });
    bubble.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
      editing = true;
      const current = itemTagValue(item, tagId);
      bubble.textContent = tagDef.name + ": ";
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "tag-value-input";
      inp.value = current ?? "";
      inp.size = Math.max(3, (current ?? "").length + 1);
      bubble.appendChild(inp);
      inp.focus();
      inp.select();
      inp.addEventListener("input", () => {
        inp.size = Math.max(3, inp.value.length + 1);
      });
      let pickerActive = false;
      // null = blur/no spread; "overwrite" = Enter; "fillBlanks" = Shift+Enter
      let spreadMode = null;
      function commit() {
        if (pickerActive) return;
        editing = false;
        const newVal = inp.value.trim() === "" ? null : inp.value.trim();
        setTagValue(item, tagId, newVal);
        spreadTagValueToSelection(item.id, tagId, newVal, spreadMode);
        renderItems();
        updateItem(item.id, { tags: [...item.tags] });
      }
      function openDatePicker() {
        const picker = document.createElement("input");
        picker.type = "date";
        picker.className = "tag-date-picker";
        const bubbleRect = bubble.getBoundingClientRect();
        picker.style.position = "fixed";
        picker.style.left = bubbleRect.left + "px";
        picker.style.top = (bubbleRect.bottom + 2) + "px";
        picker.style.zIndex = "2000";
        const seed = inp.value || current;
        if (seed) {
          try { picker.value = new Date(seed).toISOString().slice(0, 10); } catch (e) {}
        }
        document.body.appendChild(picker);
        pickerActive = true;
        picker.focus();
        try { picker.showPicker(); } catch (e) {}
        let closed = false;
        function closePicker(andCommit) {
          if (closed) return;
          closed = true;
          pickerActive = false;
          if (picker.value) {
            inp.value = picker.value;
            inp.size = Math.max(3, inp.value.length + 1);
          }
          if (document.body.contains(picker)) picker.remove();
          if (andCommit) {
            // Picking a date is an explicit commit — spread to selection by
            // default, same as pressing Enter in the text input.
            spreadMode = "overwrite";
            commit();
          } else {
            inp.focus();
          }
        }
        picker.addEventListener("change", () => closePicker(true));
        picker.addEventListener("keydown", (pke) => {
          if (pke.key === "Enter") { pke.preventDefault(); closePicker(true); }
          if (pke.key === "Escape") { closed = true; pickerActive = false; picker.remove(); inp.focus(); }
          pke.stopPropagation();
        });
        picker.addEventListener("blur", () => setTimeout(() => closePicker(false), 150));
      }
      inp.addEventListener("blur", commit);
      inp.addEventListener("keydown", (ke) => {
        if (ke.key === "Enter") { ke.preventDefault(); spreadMode = ke.shiftKey ? "fillBlanks" : "overwrite"; inp.blur(); }
        if (ke.key === "Escape") { inp.value = current ?? ""; inp.blur(); }
        if (ke.ctrlKey && ke.key === "d") {
          ke.preventDefault();
          openDatePicker();
        }
        ke.stopPropagation();
      });
      // Auto-open the date picker if the existing value looks like a date
      if (friendlyDate(current)) {
        openDatePicker();
      }
    });
    tagsContainer.appendChild(bubble);
  }
  return tagsContainer;
}

function createMenuButton(item) {
  // Mobile-only: replaces the per-row "x" delete with a hamburger that opens
  // a small icon popover (move/add/copy/delete). The hamburger lives on the
  // right edge so its position is predictable independent of tag count.
  const btn = document.createElement("button");
  btn.className = "item-menu-btn-anchor";
  btn.textContent = "\u2630";  // \u2630
  btn.title = "Actions";
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    // Make the menu's target item obvious by selecting it (replaces any
    // existing selection — the popover acts on a single item).
    selectedIds.clear();
    selectedIds.add(item.id);
    state.lastSelectedId = item.id;
    applySelectionStyles();
    showItemMenu(item.id, btn);
  });
  return btn;
}

function createDeleteButton(item) {
  const btnDel = document.createElement("button");
  btnDel.className = "btn-icon";
  btnDel.textContent = "\u00d7";
  btnDel.title = "Delete";
  btnDel.addEventListener("click", (e) => {
    if (e.ctrlKey) {
      const idx = state.currentItems.indexOf(item);
      const [start, end] = getChildRange(idx);
      const ids = new Set([item.id, ...state.currentItems.slice(start, end).map(it => it.id)]);
      state.currentItems = state.currentItems.filter(it => !ids.has(it.id));
      renderItems();
      api(`/lists/${state.currentListId}/items/bulk-delete`, {
        method: "POST",
        body: { item_ids: [...ids] },
      }).then(settleMutation, onMutationFailed);
    } else {
      deleteItem(item.id);
    }
  });
  return btnDel;
}

function renderReorderDropZones(startRow, endRow) {
  // Find the visible-row span covered by the source block so we can skip the
  // drop zones that would leave it where it already is: the zone immediately
  // above the block, any zone inside the block, and the zone immediately
  // below it. (For collapsed/filtered blocks with no visible rows, nothing
  // is skipped — those would all be real moves anyway.)
  let firstBlockRow = -1, lastBlockRow = -1;
  if (state.reorderBlockIds) {
    for (let r = 0; r < state.visibleList.length; r++) {
      if (state.reorderBlockIds.has(state.visibleList[r].item.id)) {
        if (firstBlockRow === -1) firstBlockRow = r;
        lastBlockRow = r;
      }
    }
  }
  for (let row = startRow; row <= endRow && row <= state.visibleList.length; row++) {
    if (firstBlockRow !== -1 && row >= firstBlockRow && row <= lastBlockRow + 1) continue;
    const dz = document.createElement("div");
    dz.className = "reorder-dropzone";
    dz.style.position = "absolute";
    dz.style.top = (row * state.ITEM_HEIGHT - 10) + "px";
    dz.style.left = "0";
    dz.style.right = "0";
    dz.style.height = "20px";
    dz.style.zIndex = "50";
    const targetDataIdx = row < state.visibleList.length ? state.visibleList[row].dataIdx : state.currentItems.length;
    dz.addEventListener("click", () => commitReorderAt(targetDataIdx));
    itemsEl.appendChild(dz);
  }
}

// --- Main viewport renderer ---

export function renderViewport() {
  const container = document.getElementById("items-container");
  const scrollTop = container.scrollTop;
  const viewHeight = container.clientHeight;

  const startRow = Math.max(0, Math.floor(scrollTop / state.ITEM_HEIGHT) - RENDER_OVERSCAN);
  const endRow = Math.min(state.visibleList.length, Math.ceil((scrollTop + viewHeight) / state.ITEM_HEIGHT) + RENDER_OVERSCAN);

  itemsEl.innerHTML = "";
  foldGutter.innerHTML = "";

  for (let row = startRow; row < endRow; row++) {
    const { item, dataIdx, displayIdx, isParent, isCollapsed, isFilterAncestor } = state.visibleList[row];

    // Gutter toggle
    if (isParent) {
      const btn = document.createElement("button");
      btn.className = "gutter-toggle";
      btn.style.top = (row * state.ITEM_HEIGHT) + "px";
      btn.textContent = isCollapsed ? "\u25b6" : "\u25bc";
      btn.title = isCollapsed ? "Expand (Ctrl+.)" : "Collapse (Ctrl+.)";
      btn.addEventListener("click", () => toggleCollapse(item.id));
      foldGutter.appendChild(btn);
    }

    const li = document.createElement("li");
    li.className = "item" + (item.done ? " done" : "") + (isFilterAncestor ? " filter-ancestor" : "")
      + (selectedIds.has(item.id) ? " selected" : "");
    li.dataset.id = item.id;
    li.dataset.depth = item.depth;
    li.dataset.index = dataIdx;
    li.style.position = "absolute";
    li.style.top = (row * state.ITEM_HEIGHT) + "px";
    li.style.left = "0";
    li.style.right = "0";

    li.addEventListener("mousedown", (e) => {
      if (mobileQuery.matches) return;  // mobile uses span click handler + touch setup
      if (e.button === 2) return;
      if (e.target.type === "checkbox") return;
      if (e.target.closest(".tag-bubble")) return;
      if (e.target.closest(".btn-icon")) return;
      if (e.shiftKey) e.preventDefault();
      onItemMouseDown(e, item.id, !!e.target.closest(".item-text"));
    });
    li.addEventListener("contextmenu", (e) => {
      showContextMenu(e, item.id, e.ctrlKey);
    });
    setupItemTouch(li, item.id);

    const cb = createItemCheckbox(item, displayIdx);
    const txt = createItemTextElement(item);
    const tagsContainer = createTagBubbles(item, displayIdx);

    // Child count badge
    const badge = document.createElement("span");
    badge.className = "child-count";
    if (isParent && isCollapsed) {
      const [start, end] = getChildRange(dataIdx);
      badge.textContent = `(${end - start})`;
    }

    const leftGroup = document.createElement("div");
    leftGroup.className = "item-left";
    if (item.depth > 0) leftGroup.style.paddingLeft = (item.depth * 1.5) + "rem";
    leftGroup.append(cb, txt);
    if (mobileQuery.matches) {
      // Mobile: hamburger replaces the per-row "x" and lives at the far right,
      // past the tags, so its position is predictable.
      li.append(leftGroup, tagsContainer, badge, createMenuButton(item));
    } else {
      li.append(leftGroup, createDeleteButton(item), tagsContainer, badge);
    }
    if (state.reorderItemId) li.classList.toggle("drag-source", state.reorderBlockIds.has(item.id));
    itemsEl.appendChild(li);
  }

  if (state.reorderItemId) renderReorderDropZones(startRow, endRow);
  if (state.addModeItemId) renderAddDropZones();
}

function updateCollapseBar(maxDepth) {
  collapseBar.innerHTML = "";
  if (maxDepth === 0) {
    collapseBar.classList.add("hidden");
    return;
  }
  collapseBar.classList.remove("hidden");

  const label = document.createElement("span");
  label.className = "collapse-label";
  label.textContent = "Depth:";
  collapseBar.appendChild(label);

  for (let d = 0; d <= maxDepth; d++) {
    const btn = document.createElement("button");
    btn.className = "collapse-depth-btn";
    btn.textContent = d;
    btn.title = `Toggle collapse at depth ${d} (Ctrl+${d})`;
    btn.addEventListener("click", () => {
      // Check if all parents at this depth are already collapsed
      let allCollapsed = true;
      for (let i = 0; i < state.currentItems.length; i++) {
        if (state.currentItems[i].depth === d && hasChildren(i) && !collapsedIds.has(state.currentItems[i].id)) {
          allCollapsed = false;
          break;
        }
      }
      if (allCollapsed) {
        // Already collapsed at this depth — expand everything
        expandAll();
      } else {
        // Expand above, collapse at depth d
        for (let above = 0; above < d; above++) {
          expandAllAtDepthNoRender(above);
        }
        collapseAllAtDepth(d);
      }
    });
    collapseBar.appendChild(btn);
  }

  const btnAll = document.createElement("button");
  btnAll.className = "collapse-depth-btn";
  btnAll.textContent = "All";
  btnAll.title = "Expand all (Ctrl+E)";
  btnAll.addEventListener("click", expandAll);
  collapseBar.appendChild(btnAll);
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  state.ITEM_HEIGHT = getItemHeight();

  // Wire up scroll-based viewport rendering
  document.getElementById("items-container").addEventListener("scroll", () => {
    if (state._suppressScrollRender) return;
    if (state.visibleList.length > 0) renderViewport();
  });

  // Tooltip for truncated item text and date tag values (desktop only)
  if (!_isMobile) {
    const tooltip = document.getElementById("item-tooltip");
    const itemsContainer = document.getElementById("items-container");

    itemsContainer.addEventListener("mouseover", (e) => {
      // Completion timestamp on checked-item checkbox
      const cb = e.target.closest('.item input[type="checkbox"]');
      if (cb && cb.checked) {
        const itemEl = cb.closest(".item");
        const id = itemEl?.dataset?.id;
        const it = id && state.currentItems.find((x) => x.id === id);
        if (it && it.completed) {
          const friendly = friendlyDate(it.completed) ?? new Date(it.completed).toLocaleString();
          tooltip.textContent = `Completed ${friendly}`;
          tooltip.classList.remove("hidden");
          const rect = cb.getBoundingClientRect();
          tooltip.style.left = rect.left + "px";
          tooltip.style.top = (rect.bottom + 2) + "px";
          return;
        }
      }
      // Date tag bubble tooltip
      const bubble = e.target.closest(".tag-bubble");
      if (bubble && bubble.dataset.rawDate) {
        tooltip.textContent = bubble.dataset.rawDate;
        tooltip.classList.remove("hidden");
        const rect = bubble.getBoundingClientRect();
        tooltip.style.left = rect.left + "px";
        tooltip.style.top = (rect.bottom + 2) + "px";
        return;
      }
      // Truncated item text tooltip
      const txt = e.target.closest(".item-text");
      if (!txt || txt.scrollWidth <= txt.clientWidth) {
        tooltip.classList.add("hidden");
        return;
      }
      tooltip.textContent = txt.value ?? txt.textContent;
      tooltip.classList.remove("hidden");
      const rect = txt.getBoundingClientRect();
      tooltip.style.left = rect.left + "px";
      tooltip.style.top = (rect.bottom + 2) + "px";
    });

    itemsContainer.addEventListener("mouseout", (e) => {
      if (
        e.target.closest(".item-text") ||
        e.target.closest(".tag-bubble") ||
        e.target.closest('.item input[type="checkbox"]')
      ) {
        tooltip.classList.add("hidden");
      }
    });
  }
}
