// -------------------------------------------------------------------
// Context menu
// -------------------------------------------------------------------

const ctxMenu = document.getElementById("context-menu");
const ctxHeader = document.getElementById("context-menu-header");
const ctxDelete = document.getElementById("ctx-delete");
const ctxCopy = document.getElementById("ctx-copy");
const ctxTags = document.getElementById("ctx-tags");
let ctxItemId = null;
let ctxHierarchy = false;

function showContextMenu(e, itemId, hierarchy) {
  e.preventDefault();
  hideListContextMenu();
  ctxItemId = itemId;
  ctxHierarchy = hierarchy;

  const item = currentItems.find((it) => it.id === itemId);
  if (!item) return;

  const multiSel = selectedIds.size > 1 && selectedIds.has(itemId);
  ctxHeader.textContent = multiSel ? `${selectedIds.size} items selected` : (item.text || "(empty)");
  ctxDelete.textContent = multiSel ? `Delete ${selectedIds.size} items` : hierarchy ? "Delete hierarchy" : "Delete";
  ctxCopy.textContent = multiSel ? `Copy ${selectedIds.size} items` : hierarchy ? "Copy hierarchy" : "Copy to clipboard";

  // Show/hide "Visit link"
  const urlMatch = item.text.match(/https?:\/\/[^\s]+/);
  const ctxLink = document.getElementById("ctx-link");
  if (urlMatch) {
    ctxLink.classList.remove("disabled");
    ctxLink.dataset.url = urlMatch[0];
  } else {
    ctxLink.classList.add("disabled");
    ctxLink.dataset.url = "";
  }

  // Indent/Outdent
  const ctxIndent = document.getElementById("ctx-indent");
  const ctxOutdent = document.getElementById("ctx-outdent");
  ctxIndent.style.display = hierarchy ? "none" : "";
  ctxOutdent.style.display = hierarchy ? "none" : "";
  if (!hierarchy) {
    ctxIndent.classList.toggle("disabled", item.depth >= 20);
    ctxOutdent.classList.toggle("disabled", item.depth <= 0);
  }

  // Select to here (only when there's already a selection to extend from)
  const ctxSelectTo = document.getElementById("ctx-select-to");
  const showSelectTo = lastSelectedId && lastSelectedId !== itemId;
  ctxSelectTo.style.display = showSelectTo ? "" : "none";

  // Build tag list
  ctxTags.innerHTML = "";
  for (const tagDef of currentTags) {
    const row = document.createElement("div");
    row.className = "context-menu-tag";

    const check = document.createElement("span");
    check.className = "ctx-tag-check";

    if (hierarchy) {
      const dataIdx = currentItems.indexOf(item);
      const [start, end] = getChildRange(dataIdx);
      const block = [item, ...currentItems.slice(start, end)];
      const allHave = block.every((it) => itemHasTag(it, tagDef.id));
      const someHave = block.some((it) => itemHasTag(it, tagDef.id));
      check.textContent = allHave ? "\u2713" : someHave ? "\u2013" : "";
    } else if (selectedIds.size > 1 && selectedIds.has(ctxItemId)) {
      const block = currentItems.filter((it) => selectedIds.has(it.id));
      const allHave = block.every((it) => itemHasTag(it, tagDef.id));
      const someHave = block.some((it) => itemHasTag(it, tagDef.id));
      check.textContent = allHave ? "\u2713" : someHave ? "\u2013" : "";
    } else {
      check.textContent = itemHasTag(item, tagDef.id) ? "\u2713" : "";
    }

    const dot = document.createElement("span");
    dot.className = "ctx-tag-dot";
    dot.style.background = tagDef.color;

    const name = document.createElement("span");
    name.textContent = tagDef.name;

    row.append(check, dot, name);

    // Tag value editing (non-hierarchy, when tag is applied)
    if (!hierarchy && itemHasTag(item, tagDef.id)) {
      const tagVal = itemTagValue(item, tagDef.id);
      const valSpan = document.createElement("span");
      valSpan.className = "ctx-tag-value";
      const friendly = friendlyDate(tagVal);
      valSpan.textContent = friendly ?? tagVal ?? "set value";
      if (!tagVal) valSpan.style.opacity = "0.4";
      valSpan.addEventListener("click", (ve) => {
        ve.stopPropagation();
        // If the value already looks like a date, jump straight to the date picker
        if (friendlyDate(tagVal)) {
          dateBtn.click();
          return;
        }
        const valInp = document.createElement("input");
        valInp.type = "text";
        valInp.className = "ctx-tag-value-input";
        valInp.value = tagVal ?? "";
        valInp.placeholder = "value";
        valSpan.replaceWith(valInp);
        valInp.focus();
        valInp.select();
        // null = blur/no spread; "overwrite" = Enter; "fillBlanks" = Shift+Enter
        let spreadMode = null;
        let aborted = false;
        function commitVal() {
          if (aborted) { showContextMenuForCurrentItem(); return; }
          const newVal = valInp.value.trim() === "" ? null : valInp.value.trim();
          setTagValue(item, tagDef.id, newVal);
          spreadTagValueToSelection(itemId, tagDef.id, newVal, spreadMode);
          updateItem(itemId, { tags: [...item.tags] });
          showContextMenuForCurrentItem();
        }
        valInp.addEventListener("blur", commitVal);
        valInp.addEventListener("keydown", (ke) => {
          if (ke.key === "Enter") { ke.preventDefault(); spreadMode = ke.shiftKey ? "fillBlanks" : "overwrite"; valInp.blur(); }
          if (ke.key === "Escape") { ke.preventDefault(); aborted = true; valInp.blur(); }
          ke.stopPropagation();
        });
        valInp.addEventListener("click", (ce) => ce.stopPropagation());
      });
      row.appendChild(valSpan);

      // Date picker button
      const dateBtn = document.createElement("button");
      dateBtn.className = "ctx-tag-date-btn";
      dateBtn.textContent = "\u{1F4C5}";
      dateBtn.title = "Pick date";
      dateBtn.addEventListener("click", (de) => {
        de.stopPropagation();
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
          if (picker.value) {
            setTagValue(item, tagDef.id, picker.value);
            spreadTagValueToSelection(itemId, tagDef.id, picker.value, "overwrite");
            updateItem(itemId, { tags: [...item.tags] });
            showContextMenuForCurrentItem();
          }
          picker.remove();
        });
        picker.addEventListener("blur", () => setTimeout(() => { if (document.body.contains(picker)) picker.remove(); }, 200));
        picker.focus();
        try { picker.showPicker(); } catch (e) {}
      });
      row.appendChild(dateBtn);
    }

    row.addEventListener("click", () => {
      if (hierarchy) {
        toggleTagOnContextHierarchy(tagDef.id);
      } else {
        toggleTagOnContextItem(tagDef.id);
      }
    });
    ctxTags.appendChild(row);
  }

  // Position menu
  ctxMenu.classList.remove("hidden");
  ctxMenu.classList.remove("peek");
  if (mobileQuery.matches) {
    // Bottom sheet — CSS handles positioning, show visual backdrop only
    ctxMenu.style.left = "";
    ctxMenu.style.top = "";
    panelBackdrop.style.pointerEvents = "none";
    panelBackdrop.classList.add("active");
    // Scroll item above the bottom sheet
    const itemEl = itemsEl.querySelector(`.item[data-id="${itemId}"]`);
    if (itemEl) {
      const menuTop = window.innerHeight - ctxMenu.getBoundingClientRect().height;
      const itemRect = itemEl.getBoundingClientRect();
      if (itemRect.bottom > menuTop) {
        itemsContainer.scrollBy({ top: itemRect.bottom - menuTop + 10, behavior: "smooth" });
      }
    }
  } else {
    const menuRect = ctxMenu.getBoundingClientRect();
    let x = e.clientX;
    let y = e.clientY;
    if (x + menuRect.width > window.innerWidth) x = window.innerWidth - menuRect.width - 5;
    if (y + menuRect.height > window.innerHeight) y = window.innerHeight - menuRect.height - 5;
    ctxMenu.style.left = x + "px";
    ctxMenu.style.top = y + "px";
  }
}

function hideContextMenu() {
  ctxMenu.classList.add("hidden");
  ctxMenu.classList.remove("peek");
  if (mobileQuery.matches) {
    panelBackdrop.classList.remove("active");
    panelBackdrop.style.pointerEvents = "";
  }
  ctxItemId = null;
}

function isTextTruncated(itemId) {
  const el = itemsEl.querySelector(`.item[data-id="${itemId}"] .item-text`);
  if (!el) return false;
  return el.scrollWidth > el.clientWidth + 1;
}

function showPeek(itemId) {
  if (!mobileQuery.matches) return;
  const item = currentItems.find((it) => it.id === itemId);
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

  ctxItemId = itemId;
  ctxHierarchy = false;
  ctxMenu.classList.remove("hidden");
  ctxMenu.classList.add("peek");
  ctxMenu.style.left = "";
  ctxMenu.style.top = "";
  // No backdrop — peek is non-modal
  panelBackdrop.classList.remove("active");
  panelBackdrop.style.pointerEvents = "";
}

// Tap on the peek opens the full context menu
(function setupPeekTap() {
  if (!ctxMenu) return;
  ctxMenu.addEventListener("click", (e) => {
    if (!ctxMenu.classList.contains("peek")) return;
    if (!ctxItemId) return;
    e.stopPropagation();
    const fakeEvent = { preventDefault() {}, clientX: 0, clientY: 0 };
    showContextMenu(fakeEvent, ctxItemId, false);
  });
})();

function toggleTagOnContextItem(tagId) {
  const item = currentItems.find((it) => it.id === ctxItemId);
  if (!item) return;
  // If multiple items are selected and the context target is one of them,
  // apply the toggle across the whole selection.
  if (selectedIds.size > 1 && selectedIds.has(ctxItemId)) {
    const block = currentItems.filter((it) => selectedIds.has(it.id));
    const allHave = block.every((it) => itemHasTag(it, tagId));
    const updates = [];
    for (const it of block) {
      if (allHave) removeTagFromItemData(it, tagId);
      else addTagToItem(it, tagId);
      updates.push({ id: it.id, tags: [...it.tags] });
    }
    renderItems();
    api(`/lists/${currentListId}/items`, {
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
  api(`/lists/${currentListId}/items/${ctxItemId}`, {
    method: "PATCH",
    body: { tags: item.tags },
  }).then(settleMutation, onMutationFailed);
  showContextMenuForCurrentItem();
}

function toggleTagOnContextHierarchy(tagId) {
  const item = currentItems.find((it) => it.id === ctxItemId);
  if (!item) return;
  const dataIdx = currentItems.indexOf(item);
  const [start, end] = getChildRange(dataIdx);
  const block = [item, ...currentItems.slice(start, end)];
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
  api(`/lists/${currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
  showContextMenuForCurrentItem();
}

function showContextMenuForCurrentItem() {
  // Re-show the menu at its current position to refresh tag checks
  if (!ctxItemId) return;
  const rect = ctxMenu.getBoundingClientRect();
  const fakeEvent = { preventDefault() {}, clientX: rect.left, clientY: rect.top };
  showContextMenu(fakeEvent, ctxItemId, ctxHierarchy);
}

ctxDelete.addEventListener("click", () => {
  if (!ctxItemId) return;
  let ids;
  if (selectedIds.size > 1 && selectedIds.has(ctxItemId)) {
    ids = new Set(selectedIds);
  } else if (ctxHierarchy) {
    const item = currentItems.find((it) => it.id === ctxItemId);
    if (!item) return;
    const dataIdx = currentItems.indexOf(item);
    const [start, end] = getChildRange(dataIdx);
    ids = new Set([item.id, ...currentItems.slice(start, end).map((it) => it.id)]);
  } else {
    ids = new Set([ctxItemId]);
  }
  currentItems = currentItems.filter((it) => !ids.has(it.id));
  selectedIds.clear();
  renderItems();
  api(`/lists/${currentListId}/items/bulk-delete`, {
    method: "POST",
    body: { item_ids: [...ids] },
  }).then(settleMutation, onMutationFailed);
  hideContextMenu();
});

ctxCopy.addEventListener("click", async () => {
  if (!ctxItemId) return;
  let items;
  if (selectedIds.size > 1 && selectedIds.has(ctxItemId)) {
    // Copy all selected items in their list order
    items = currentItems.filter((it) => selectedIds.has(it.id));
  } else if (ctxHierarchy) {
    const item = currentItems.find((it) => it.id === ctxItemId);
    if (!item) return;
    const dataIdx = currentItems.indexOf(item);
    const [start, end] = getChildRange(dataIdx);
    items = [item, ...currentItems.slice(start, end)];
  } else {
    const item = currentItems.find((it) => it.id === ctxItemId);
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

const ctxGather = document.getElementById("ctx-gather");

ctxGather.addEventListener("click", () => {
  if (!ctxItemId) return;
  const target = currentItems.find((it) => it.id === ctxItemId);
  if (!target) return;
  const targetIdx = currentItems.indexOf(target);
  const targetName = target.text.trim().toLowerCase();
  const targetDepth = target.depth;

  // Determine search scope
  let scopeStart = 0;
  let scopeEnd = currentItems.length;
  if (targetDepth > 0) {
    // Find parent's hierarchy bounds
    for (let i = targetIdx - 1; i >= 0; i--) {
      if (currentItems[i].depth < targetDepth) {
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
    if (currentItems[i].depth === targetDepth &&
        currentItems[i].text.trim().toLowerCase() === targetName) {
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
      childrenToGather.push(currentItems[c]);
      indicesToRemove.add(c);
    }
    // Mark the duplicate parent for removal
    indicesToRemove.add(mi);
  }

  // Sort gathered children by their original index to maintain global order
  childrenToGather.sort((a, b) => currentItems.indexOf(a) - currentItems.indexOf(b));

  // Find where to insert: after target's existing children
  const [, targetChildEnd] = getChildRange(targetIdx);

  // Remove gathered items from list
  currentItems = currentItems.filter((_, i) => !indicesToRemove.has(i));

  // Find target's new position (may have shifted after removals)
  const newTargetIdx = currentItems.indexOf(target);
  const [, newEnd] = getChildRange(newTargetIdx);

  // Insert gathered children after existing children
  currentItems.splice(newEnd, 0, ...childrenToGather);

  renderItems();
  hideContextMenu();

  // Send gather request to server
  api(`/lists/${currentListId}/items/gather`, {
    method: "POST",
    body: { item_id: ctxItemId },
  }).then(settleMutation, onMutationFailed);
});

document.getElementById("ctx-indent").addEventListener("click", () => {
  if (!ctxItemId) return;
  hideContextMenu();
  const ids = selectedIds.size > 1 ? [...selectedIds] : [ctxItemId];
  const updates = [];
  for (const id of ids) {
    const item = currentItems.find(it => it.id === id);
    if (item && item.depth < 20) {
      item.depth += 1;
      updates.push({ id, depth: item.depth });
    }
  }
  if (updates.length === 0) return;
  renderItems();
  api(`/lists/${currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
});

document.getElementById("ctx-outdent").addEventListener("click", () => {
  if (!ctxItemId) return;
  hideContextMenu();
  const ids = selectedIds.size > 1 ? [...selectedIds] : [ctxItemId];
  const updates = [];
  for (const id of ids) {
    const item = currentItems.find(it => it.id === id);
    if (item && item.depth > 0) {
      item.depth -= 1;
      updates.push({ id, depth: item.depth });
    }
  }
  if (updates.length === 0) return;
  renderItems();
  api(`/lists/${currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
});

document.getElementById("ctx-select-to").addEventListener("click", () => {
  if (!ctxItemId || !lastSelectedId) return;
  const targetId = ctxItemId;
  hideContextMenu();
  const visibleIds = getVisibleItemIds();
  const anchorIdx = visibleIds.indexOf(lastSelectedId);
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

