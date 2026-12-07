// -------------------------------------------------------------------
// Keyboard shortcuts
// -------------------------------------------------------------------

document.addEventListener("keydown", (e) => {
  if (!currentListId) return;

  // Escape on a focused item text input — blur it. Native browser default
  // doesn't blur on Escape inside <input>; users hitting Escape generally
  // mean "I'm done editing." The blur handler still fires, so any pending
  // text edits are saved.
  if (e.key === "Escape") {
    const a = document.activeElement;
    if (a && a.classList && a.classList.contains("item-text")) {
      a.blur();
      return;
    }
  }

  // Ctrl+. — toggle collapse on focused item
  if (e.ctrlKey && e.key === ".") {
    e.preventDefault();
    const focused = document.activeElement;
    const itemEl = focused?.closest?.(".item");
    if (itemEl) {
      const id = itemEl.dataset.id;
      const idx = parseInt(itemEl.dataset.index, 10);
      if (hasChildren(idx)) toggleCollapse(id);
    }
    return;
  }

  // Ctrl+0..9 — toggle collapse at depth N
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key >= "0" && e.key <= "9") {
    const depth = parseInt(e.key, 10);
    const maxDepth = currentItems.reduce((m, it) => Math.max(m, it.depth), 0);
    if (depth <= maxDepth) {
      e.preventDefault();
      let anyExpanded = false;
      for (let i = 0; i < currentItems.length; i++) {
        if (currentItems[i].depth === depth && hasChildren(i) && !collapsedIds.has(currentItems[i].id)) {
          anyExpanded = true;
          break;
        }
      }
      if (anyExpanded) collapseAllAtDepth(depth);
      else expandAllAtDepth(depth);
    }
    return;
  }

  // Ctrl+E — expand all
  if (e.ctrlKey && e.key === "e" && !e.shiftKey && !e.altKey) {
    if (document.activeElement?.classList?.contains("item-text")) return;
    e.preventDefault();
    expandAll();
    return;
  }

  // Ctrl+Z — undo
  if (e.ctrlKey && e.key === "z" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    performUndo();
    return;
  }

  // Ctrl+Shift+Z or Ctrl+Y — redo
  if (e.ctrlKey && ((e.key === "z" && e.shiftKey) || (e.key === "y" && !e.shiftKey)) && !e.altKey) {
    e.preventDefault();
    performRedo();
    return;
  }

  // Shift+Up / Shift+Down — grow the selection (desktop). The first press
  // while editing is caught by the input's own keydown (which blurs); these
  // subsequent presses arrive here with no item-text focused. That first
  // press also bubbles up to here, by which time the input has blurred — the
  // defaultPrevented check stops it growing the selection a second time.
  if (e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")
      && !e.defaultPrevented
      && !mobileQuery.matches
      && !document.activeElement?.classList?.contains("item-text")) {
    e.preventDefault();
    growSelectionByArrow(e.key === "ArrowUp" ? -1 : 1);
    return;
  }

  // Enter / Shift+Enter — new item below the single selected item when it's
  // selected without a text cursor (e.g. clicked on the row's blank area, or
  // Escape'd out of editing). With a cursor, the input's own keydown handles
  // it; with keyboard focus on anything else (button, search box, tag value)
  // Enter belongs to that control.
  if (e.key === "Enter" && !e.ctrlKey && !e.altKey && !e.metaKey
      && !e.repeat && !e.defaultPrevented && !mobileQuery.matches
      && (!document.activeElement || document.activeElement === document.body)
      && !document.querySelector(".modal-overlay:not(.hidden)")
      && ctxMenu.classList.contains("hidden")) {
    if (addItemAfterSelected(e.shiftKey)) e.preventDefault();
    return;
  }

  // Tab / Shift+Tab — adjust indent of multiple selected items.
  // Single-item Tab is handled by the focused input's own keydown; here we
  // cover the multi-select case where no input has keyboard focus and the
  // browser would otherwise walk the focus ring.
  if (e.key === "Tab" && !e.defaultPrevented && selectedIds.size > 1) {
    e.preventDefault();
    changeDepthSelected(e.shiftKey ? -1 : 1);
    return;
  }

  // Backspace/Delete — delete all selected items (only when multiple selected)
  if ((e.key === "Backspace" || e.key === "Delete") && selectedIds.size > 1) {
    e.preventDefault();
    const ids = [...selectedIds];
    currentItems = currentItems.filter(it => !selectedIds.has(it.id));
    selectedIds.clear();
    lastSelectedId = null;
    renderItems();
    api(`/lists/${currentListId}/items/bulk-delete`, {
      method: "POST",
      body: { item_ids: ids },
    }).then(settleMutation, onMutationFailed);
    return;
  }
});

