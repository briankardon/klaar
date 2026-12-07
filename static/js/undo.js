// -------------------------------------------------------------------
// Undo / Redo
// -------------------------------------------------------------------

async function flushActiveEdit() {
  const active = document.activeElement;
  if (active?.classList?.contains("item-text")) {
    const itemEl = active.closest(".item");
    if (itemEl) {
      const itemId = itemEl.dataset.id;
      const item = currentItems.find((it) => it.id === itemId);
      const val = active.value.trim();
      if (item && val !== item.text) {
        item.text = val;
        await api(`/lists/${currentListId}/items/${itemId}`, {
          method: "PATCH",
          body: { text: val },
        });
      }
    }
  }
}

// Diff old vs new state to pick a single item worth scrolling to after
// undo/redo. Priority: items the operation added, then items it modified
// in place, then a neighbor of items it removed. Only returns an id that
// is currently in the visible list — best-effort, so a change that lands
// entirely on filtered/collapsed items just doesn't auto-scroll.
function pickUndoRedoScrollTarget(oldItems, newItems) {
  const oldById = new Map(oldItems.map((it) => [it.id, it]));
  const newById = new Map(newItems.map((it) => [it.id, it]));
  const visibleSet = new Set(visibleList.map((v) => v.item.id));
  // 1. Added items (in new, not in old)
  for (const it of newItems) {
    if (!oldById.has(it.id) && visibleSet.has(it.id)) return it.id;
  }
  // 2. In-place changes (text, depth, done, tags)
  for (const it of newItems) {
    const o = oldById.get(it.id);
    if (!o || !visibleSet.has(it.id)) continue;
    if (o.text !== it.text || o.depth !== it.depth || o.done !== it.done) return it.id;
    if (JSON.stringify(o.tags) !== JSON.stringify(it.tags)) return it.id;
  }
  // 3. Neighbor of a removed item (in old, not in new). Prefer previous,
  //    fall back to next, find one that's currently visible.
  for (let i = 0; i < oldItems.length; i++) {
    if (newById.has(oldItems[i].id)) continue;
    for (let j = i - 1; j >= 0; j--) {
      const nid = oldItems[j].id;
      if (newById.has(nid) && visibleSet.has(nid)) return nid;
    }
    for (let j = i + 1; j < oldItems.length; j++) {
      const nid = oldItems[j].id;
      if (newById.has(nid) && visibleSet.has(nid)) return nid;
    }
  }
  return null;
}

async function performUndo() {
  if (!currentListId) return;
  await flushActiveEdit();
  const oldItems = currentItems;
  const data = await api(`/lists/${currentListId}/undo`, { method: "POST" });
  if (data && !data.error) {
    currentItems = data.items;
    currentTags = data.tags || [];
    renderItems();
    renderTagPane();
    const target = pickUndoRedoScrollTarget(oldItems, currentItems);
    if (target) scrollToItem(target);
  }
}

async function performRedo() {
  if (!currentListId) return;
  const oldItems = currentItems;
  const data = await api(`/lists/${currentListId}/redo`, { method: "POST" });
  if (data && !data.error) {
    currentItems = data.items;
    currentTags = data.tags || [];
    renderItems();
    renderTagPane();
    const target = pickUndoRedoScrollTarget(oldItems, currentItems);
    if (target) scrollToItem(target);
  }
}

// Mobile undo/redo buttons + native shake-to-undo interception
if (mobileQuery.matches) {
  document.getElementById("btn-undo").addEventListener("click", () => performUndo());
  document.getElementById("btn-redo").addEventListener("click", () => performRedo());

  // Intercept native shake-to-undo when an input is focused
  document.addEventListener("beforeinput", (e) => {
    if (e.inputType === "historyUndo") {
      e.preventDefault();
      performUndo();
    } else if (e.inputType === "historyRedo") {
      e.preventDefault();
      performRedo();
    }
  });
}

