// -------------------------------------------------------------------
// Items
// -------------------------------------------------------------------

function getItemHeight() { return mobileQuery.matches ? 36 : 26; }
let ITEM_HEIGHT = getItemHeight();
const RENDER_OVERSCAN = 10; // extra items above/below viewport
const MAX_DEPTH = 20;       // must match server-side limit
let visibleList = [];        // computed list of visible items [{item, dataIdx, isParent, isCollapsed, isFilterAncestor}]

function computeVisibleList() {
  const displayItems = getSortedItems();
  const filterVis = computeFilterVisibility();
  const collapseHidden = computeCollapseHidden();
  // Build O(1) lookup from item id to currentItems index
  const idToIdx = new Map();
  for (let i = 0; i < currentItems.length; i++) {
    idToIdx.set(currentItems[i].id, i);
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

function renderItems() {
  visibleList = computeVisibleList();
  syncCompletionUI();
  const maxDepth = currentItems.reduce((m, it) => Math.max(m, it.depth), 0);
  updateCollapseBar(maxDepth);

  const totalHeight = visibleList.length * ITEM_HEIGHT;
  itemsEl.style.height = totalHeight + "px";
  itemsEl.style.position = "relative";
  foldGutter.style.minHeight = totalHeight + "px";

  renderViewport();
}

function scrollToItem(itemId) {
  if (!itemId) return;
  const row = visibleList.findIndex((v) => v.item.id === itemId);
  if (row === -1) return;
  const container = document.getElementById("items-container");
  const targetTop = row * ITEM_HEIGHT;
  const targetBottom = targetTop + ITEM_HEIGHT;
  if (targetTop < container.scrollTop || targetBottom > container.scrollTop + container.clientHeight) {
    // Center the item in the viewport
    container.scrollTop = targetTop - container.clientHeight / 2 + ITEM_HEIGHT / 2;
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

function createItemTextElement(item) {
  function handleItemEnter(inp, shiftKey) {
    // On iOS, keyboard only stays open if focus() is in the user-gesture chain.
    // Create an offscreen input and focus it synchronously to hold the keyboard
    // alive while addItemAfter/Before does async work.
    if (mobileQuery.matches) {
      if (_keyboardHolder) _keyboardHolder.remove();
      _keyboardHolder = document.createElement("input");
      _keyboardHolder.style.cssText = "position:fixed;top:-9999px;opacity:0;font-size:16px;";
      document.body.appendChild(_keyboardHolder);
      _keyboardHolder.focus();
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

  if (mobileQuery.matches) {
    const txt = document.createElement("span");
    txt.className = "item-text";
    txt.textContent = item.text;
    let tapTimer = null;
    // The tap-to-edit input. 16px font stops iOS zooming the page on focus.
    function buildMobileEditor() {
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "item-text";
      inp.style.fontSize = "16px";
      inp.value = item.text;
      let mobileDeleted = false;
      inp.addEventListener("blur", () => {
        if (mobileDeleted) return;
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
          handleItemEnter(inp, ke.shiftKey);
        }
        if ((ke.key === "Backspace" || ke.key === "Delete") && inp.value === "") {
          ke.preventDefault();
          mobileDeleted = true;
          deleteItem(item.id);
        }
      });
      return inp;
    }
    function openMobileEditor() {
      const inp = buildMobileEditor();
      txt.replaceWith(inp);
      inp.focus();
    }
    txt.addEventListener("click", (e) => {
      e.stopPropagation();
      // If a swipe gesture just completed, ignore the synthesized click
      if (_suppressNextClick) { _suppressNextClick = false; return; }
      const fullMenuOpen = !ctxMenu.classList.contains("hidden") && !ctxMenu.classList.contains("peek");
      if (fullMenuOpen) hideContextMenu();
      if (tapTimer) {
        clearTimeout(tapTimer);
        tapTimer = null;
        openMobileEditor();
      } else {
        if (selectedIds.size === 1 && selectedIds.has(item.id)) {
          selectedIds.clear();
          lastSelectedId = null;
          applySelectionStyles();
          hideContextMenu();
        } else {
          selectedIds.clear();
          selectedIds.add(item.id);
          lastSelectedId = item.id;
          applySelectionStyles();
          showPeek(item.id);
        }
        tapTimer = setTimeout(() => { tapTimer = null; }, 300);
      }
    });
    if (_autoEditId === item.id) {
      _autoEditId = null;
      const inp = buildMobileEditor();
      requestAnimationFrame(() => {
        inp.focus();
      });
      return inp;
    }
    return txt;
  }

  // Desktop: editable input
  const txt = document.createElement("input");
  txt.type = "text";
  txt.value = item.text;
  txt.draggable = false;
  txt.className = "item-text";
  let deleted = false;
  let skipBlur = false;
  txt.addEventListener("blur", () => {
    if (deleted || skipBlur) return;
    const val = txt.value.trim();
    if (val !== item.text) {
      updateItem(item.id, { text: val });
    }
  });
  txt.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleItemEnter(txt, e.shiftKey);
      return;
    }
    if ((e.key === "Backspace" || e.key === "Delete") && txt.value === "") {
      e.preventDefault();
      deleted = true;
      const allItems = Array.from(itemsEl.querySelectorAll(".item"));
      const idx = allItems.findIndex((el) => el.dataset.id === item.id);
      // Backspace conventionally merges with previous; Delete with next.
      const focusId = e.key === "Delete"
        ? (idx >= 0 && idx < allItems.length - 1 ? allItems[idx + 1].dataset.id : null)
        : (idx > 0 ? allItems[idx - 1].dataset.id : null);
      deleteItem(item.id);
      if (focusId) {
        const el = itemsEl.querySelector(`.item[data-id="${focusId}"] .item-text`);
        if (el) el.focus();
      }
      return;
    }
    if (e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      // Grow the selection instead of moving the edit cursor. Commit any
      // pending text edit first (mirrors the focus-move path below).
      e.preventDefault();
      const val = txt.value.trim();
      if (val !== item.text) {
        skipBlur = true;
        item.text = val;
        api(`/lists/${currentListId}/items/${item.id}`, {
          method: "PATCH",
          body: { text: val },
        }).then(settleMutation, onMutationFailed);
      }
      // Anchor the grow on the item being edited if it isn't already selected.
      if (!selectedIds.has(item.id)) {
        selectedIds.clear();
        selectedIds.add(item.id);
        lastSelectedId = item.id;
      }
      growSelectionByArrow(e.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown" ||
        (e.key === "ArrowLeft" && txt.selectionStart === 0 && txt.selectionEnd === 0) ||
        (e.key === "ArrowRight" && txt.selectionStart === txt.value.length && txt.selectionEnd === txt.value.length)) {
      const direction = (e.key === "ArrowUp" || e.key === "ArrowLeft") ? -1 : 1;
      const isVertical = e.key === "ArrowUp" || e.key === "ArrowDown";
      const cursorAtEnd = e.key === "ArrowUp" || e.key === "ArrowLeft";
      // For up/down, remember the viewport x to maintain column position
      const caretX = isVertical ? getCaretPixelX(txt) : null;
      e.preventDefault();
      const val = txt.value.trim();
      if (val !== item.text) {
        skipBlur = true;
        item.text = val;
        api(`/lists/${currentListId}/items/${item.id}`, {
          method: "PATCH",
          body: { text: val },
        }).then(settleMutation, onMutationFailed);
      }
      const visRow = visibleList.findIndex((v) => v.item.id === item.id);
      const targetRow = visRow + direction;
      if (targetRow >= 0 && targetRow < visibleList.length) {
        const targetTop = targetRow * ITEM_HEIGHT;
        const container = document.getElementById("items-container");
        _suppressScrollRender = true;
        if (targetTop < container.scrollTop) container.scrollTop = targetTop;
        if (targetTop + ITEM_HEIGHT > container.scrollTop + container.clientHeight) {
          container.scrollTop = targetTop + ITEM_HEIGHT - container.clientHeight;
        }
        renderViewport();
        const targetId = visibleList[targetRow].item.id;
        const el = itemsEl.querySelector(`.item[data-id="${targetId}"] .item-text`);
        if (el) {
          el.focus({ preventScroll: true });
          if (caretX != null) setCaretFromPixelX(el, caretX);
          else if (cursorAtEnd) el.setSelectionRange(el.value.length, el.value.length);
          else el.setSelectionRange(0, 0);
        }
        requestAnimationFrame(() => { _suppressScrollRender = false; });
      }
      return;
    }
    if (e.key === "Tab") {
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

function buildTagBubbleElement(tagDef, value, options = {}) {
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
  for (const tagDef of currentTags) {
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
    lastSelectedId = item.id;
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
      const idx = currentItems.indexOf(item);
      const [start, end] = getChildRange(idx);
      const ids = new Set([item.id, ...currentItems.slice(start, end).map(it => it.id)]);
      currentItems = currentItems.filter(it => !ids.has(it.id));
      renderItems();
      api(`/lists/${currentListId}/items/bulk-delete`, {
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
  if (reorderBlockIds) {
    for (let r = 0; r < visibleList.length; r++) {
      if (reorderBlockIds.has(visibleList[r].item.id)) {
        if (firstBlockRow === -1) firstBlockRow = r;
        lastBlockRow = r;
      }
    }
  }
  for (let row = startRow; row <= endRow && row <= visibleList.length; row++) {
    if (firstBlockRow !== -1 && row >= firstBlockRow && row <= lastBlockRow + 1) continue;
    const dz = document.createElement("div");
    dz.className = "reorder-dropzone";
    dz.style.position = "absolute";
    dz.style.top = (row * ITEM_HEIGHT - 10) + "px";
    dz.style.left = "0";
    dz.style.right = "0";
    dz.style.height = "20px";
    dz.style.zIndex = "50";
    const targetDataIdx = row < visibleList.length ? visibleList[row].dataIdx : currentItems.length;
    dz.addEventListener("click", () => commitReorderAt(targetDataIdx));
    itemsEl.appendChild(dz);
  }
}

// --- Main viewport renderer ---

function renderViewport() {
  const container = document.getElementById("items-container");
  const scrollTop = container.scrollTop;
  const viewHeight = container.clientHeight;

  const startRow = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - RENDER_OVERSCAN);
  const endRow = Math.min(visibleList.length, Math.ceil((scrollTop + viewHeight) / ITEM_HEIGHT) + RENDER_OVERSCAN);

  itemsEl.innerHTML = "";
  foldGutter.innerHTML = "";

  for (let row = startRow; row < endRow; row++) {
    const { item, dataIdx, displayIdx, isParent, isCollapsed, isFilterAncestor } = visibleList[row];

    // Gutter toggle
    if (isParent) {
      const btn = document.createElement("button");
      btn.className = "gutter-toggle";
      btn.style.top = (row * ITEM_HEIGHT) + "px";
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
    li.style.top = (row * ITEM_HEIGHT) + "px";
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
    if (reorderItemId) li.classList.toggle("drag-source", reorderBlockIds.has(item.id));
    itemsEl.appendChild(li);
  }

  if (reorderItemId) renderReorderDropZones(startRow, endRow);
  if (addModeItemId) renderAddDropZones();
}

// Wire up scroll-based viewport rendering
let _suppressScrollRender = false;
document.getElementById("items-container").addEventListener("scroll", () => {
  if (_suppressScrollRender) return;
  if (visibleList.length > 0) renderViewport();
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
      const it = id && currentItems.find((x) => x.id === id);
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
      for (let i = 0; i < currentItems.length; i++) {
        if (currentItems[i].depth === d && hasChildren(i) && !collapsedIds.has(currentItems[i].id)) {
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

