// -------------------------------------------------------------------
// Data mutations (optimistic update + background server sync)
// -------------------------------------------------------------------

// Where "new item below this one" should land (Enter, Add below):
//  - leaf: next sibling, directly underneath;
//  - expanded parent: its first child, so the new row still appears directly
//    underneath without adopting the existing children;
//  - collapsed parent: next sibling, after the hidden subtree (a new first
//    child would be created out of sight).
function newItemSlotBelow(item) {
  const idx = currentItems.findIndex((it) => it.id === item.id);
  if (idx === -1 || !hasChildren(idx)) return { afterId: item.id, depth: item.depth };
  if (collapsedIds.has(item.id)) {
    const [, end] = getChildRange(idx);
    return { afterId: currentItems[end - 1].id, depth: item.depth };
  }
  return { afterId: item.id, depth: Math.min(MAX_DEPTH, item.depth + 1) };
}

async function addItemAfter(afterId, depth, tags) {
  const body = { text: "", depth };
  if (afterId) body.after_id = afterId;
  if (tags) body.tags = tags;
  const result = await api(`/lists/${currentListId}/items`, {
    method: "POST",
    body,
  });
  if (result && result.id) {
    selectedIds.clear();
    selectedIds.add(result.id);
    lastSelectedId = result.id;
  }
  await refreshItems();
  focusNewItem(result);
}

async function addItemBefore(beforeId, depth, tags) {
  const body = { text: "", depth, before_id: beforeId };
  if (tags) body.tags = tags;
  const result = await api(`/lists/${currentListId}/items`, {
    method: "POST",
    body,
  });
  if (result && result.id) {
    selectedIds.clear();
    selectedIds.add(result.id);
    lastSelectedId = result.id;
  }
  await refreshItems();
  focusNewItem(result);
}

function focusNewItem(result) {
  if (!result || !result.id) return;
  if (mobileQuery.matches) _autoEditId = result.id;
  _suppressScrollRender = true;
  scrollToItem(result.id);
  renderViewport();
  const newEl = itemsEl.querySelector(`.item[data-id="${result.id}"] .item-text`);
  if (newEl && newEl.tagName === "INPUT") {
    newEl.focus({ preventScroll: true });
  }
  if (_keyboardHolder) {
    _keyboardHolder.remove();
    _keyboardHolder = null;
  }
  requestAnimationFrame(() => {
    _suppressScrollRender = false;
  });
}

// --- Desktop "add item" gestures that don't need a focused text input ---

// Guards against a second Enter / double-click landing while the POST for
// the first is still in flight (selection hasn't moved to the new item yet).
let _gestureAddPending = false;

async function addItemByGesture(afterId, depth, tags) {
  if (_gestureAddPending) return;
  _gestureAddPending = true;
  try {
    await addItemAfter(afterId, depth, tags);
  } finally {
    _gestureAddPending = false;
  }
}

// Enter with exactly one item selected but no text cursor: same result as
// Enter at the end of that item's text (Shift copies its tags, sans values).
function addItemAfterSelected(copyTags) {
  if (selectedIds.size !== 1) return false;
  const [id] = selectedIds;
  const item = currentItems.find((it) => it.id === id);
  if (!item) return false;
  const tags = copyTags ? item.tags.map((t) => ({ id: t.id, value: null })) : null;
  const { afterId, depth } = newItemSlotBelow(item);
  addItemByGesture(afterId, depth, tags);
  return true;
}

// Double-click in the blank area under the last row: append to the list.
// The new item continues at the last row's depth when that row (plus any
// collapsed children) really is the tail of the list; otherwise — a sort or
// filter has put something else at the bottom — it goes in at top level.
function addItemAtEnd() {
  let afterId = null;
  let depth = 0;
  if (currentItems.length > 0) {
    afterId = currentItems[currentItems.length - 1].id;
    const lastRow = visibleList[visibleList.length - 1];
    if (lastRow && getChildRange(lastRow.dataIdx)[1] === currentItems.length) {
      depth = lastRow.item.depth;
    }
  }
  addItemByGesture(afterId, depth, null);
}

document.getElementById("items-container").addEventListener("dblclick", (e) => {
  if (mobileQuery.matches || !currentListId) return;
  if (dragState || reorderItemId || addModeItemId) return;
  if (e.target.closest(".item")) return;
  if (e.clientY < itemsEl.getBoundingClientRect().bottom) return;
  e.preventDefault();
  window.getSelection()?.removeAllRanges();
  addItemAtEnd();
});

function toggleDoneSelected() {
  const block = currentItems.filter((it) => selectedIds.has(it.id));
  const allDone = block.every((it) => it.done);
  const newDone = !allDone;
  for (const it of block) {
    it.done = newDone;
    it.completed = newDone ? new Date().toISOString() : null;
  }
  renderItems();
  api(`/lists/${currentListId}/items`, {
    method: "PATCH",
    body: { updates: block.map((it) => ({ id: it.id, done: newDone })) },
  }).then(settleMutation, onMutationFailed);
}

function changeDepthSelected(delta, refocusId) {
  const updates = [];
  for (const it of currentItems) {
    if (!selectedIds.has(it.id)) continue;
    const newDepth = Math.max(0, Math.min(MAX_DEPTH, it.depth + delta));
    if (newDepth !== it.depth) {
      it.depth = newDepth;
      updates.push({ id: it.id, depth: newDepth });
    }
  }
  if (updates.length === 0) return;
  renderItems();
  if (refocusId) {
    const el = itemsEl.querySelector(`.item[data-id="${refocusId}"] .item-text`);
    if (el) el.focus();
  }
  api(`/lists/${currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
}

function toggleDone(item) {
  updateItem(item.id, { done: !item.done });
}

function toggleDoneHierarchy(index) {
  const [start, end] = getChildRange(index);
  const block = [currentItems[index], ...currentItems.slice(start, end)];
  const newDone = !currentItems[index].done;
  // Update all locally, re-render once
  for (const it of block) {
    it.done = newDone;
    it.completed = newDone ? new Date().toISOString() : null;
  }
  renderItems();
  // Single bulk request to server
  api(`/lists/${currentListId}/items`, {
    method: "PATCH",
    body: { updates: block.map((it) => ({ id: it.id, done: newDone })) },
  }).then(settleMutation, onMutationFailed);
}

// Every optimistic mutation ends with `.then(settleMutation, onMutationFailed)`.
// api() resolves (not rejects) on HTTP errors, so a rejected edit — a
// permission the user doesn't have, a validation failure, an item someone
// else just deleted — has to be detected here; otherwise the optimistic
// change would stay on screen while the server never applied it.
function settleMutation(res) {
  if (res && res.error) refreshItems();
  else scheduleSyncFromServer();
}

function onMutationFailed() {
  refreshItems();
}

// Schedule a full server refresh after edits go idle
let syncTimer = null;

let knownVersion = null;  // version counter from server

async function syncFromServer() {
  if (!currentListId) return;
  // Defer if the user is actively editing a tag value — a refetch would
  // destroy the open input mid-edit.
  const active = document.activeElement;
  if (active?.classList?.contains("tag-value-input") ||
      active?.classList?.contains("ctx-tag-value-input")) {
    scheduleSyncFromServer();
    return;
  }
  // Lightweight version check first
  const ver = await api(`/lists/${currentListId}/version`);
  if (ver && !ver.error && ver.version === knownVersion) return;  // no changes
  // Version changed or endpoint unavailable — fetch full list
  const data = await api(`/lists/${currentListId}`);
  if (data && !data.error) {
    knownVersion = data.version ?? null;
    currentItems = data.items;
    currentTags = data.tags || [];
    const focused = document.activeElement;
    const focusedId = focused?.closest?.(".item")?.dataset?.id;
    renderItems();
    renderTagPane();
    if (focusedId) {
      const el = itemsEl.querySelector(`.item[data-id="${focusedId}"] .item-text`);
      if (el) el.focus();
    }
    // Remote change — keep polling alive and fast
    lastActivity = Date.now();
    resetPollInterval();
  }
}

function scheduleSyncFromServer() {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(syncFromServer, 1000);
}

function updateItem(itemId, fields, {refocusId} = {}) {
  // Optimistic: update local data and re-render immediately
  const item = currentItems.find((it) => it.id === itemId);
  if (item) {
    if ("text" in fields) item.text = fields.text;
    if ("depth" in fields) item.depth = fields.depth;
    if ("done" in fields) {
      const wasDone = item.done;
      item.done = fields.done;
      if (item.done && !wasDone) item.completed = new Date().toISOString();
      else if (!item.done && wasDone) item.completed = null;
    }
    if ("tags" in fields) item.tags = fields.tags;
    renderItems();
    if (refocusId) {
      const el = itemsEl.querySelector(`.item[data-id="${refocusId}"] .item-text`);
      if (el) el.focus();
    }
  }
  // Background: send to server, reconcile later
  api(`/lists/${currentListId}/items/${itemId}`, {
    method: "PATCH",
    body: fields,
  }).then(settleMutation, onMutationFailed);
}

function deleteItem(itemId) {
  // Optimistic: remove locally and re-render
  currentItems = currentItems.filter((it) => it.id !== itemId);
  renderItems();
  // Background: send to server
  api(`/lists/${currentListId}/items/${itemId}`, { method: "DELETE" })
    .then(settleMutation, onMutationFailed);
}


