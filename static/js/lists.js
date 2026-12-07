import {
  collapsedIds, hiddenTagIds, selectedIds, state, tagFilters, textFilters,
} from "./state.js";
import {
  api, btnNewList, emptyState, hidePaneDivider, listIndex, listTitle, listView, mobileQuery,
  searchInput, showPaneDivider, tagPane,
} from "./core.js";
import { renderItems } from "./items.js";
import { addItemAfter } from "./mutations.js";
import { renderFilterBar } from "./filters.js";
import { renderTagPane } from "./tags.js";
import { applyViewState, renderViewPane, saveViewsToServer, viewListEl } from "./views.js";
import { leaveList, showListContextMenu } from "./list-menu.js";
import { closePanels, startPolling } from "./shell.js";

// -------------------------------------------------------------------
// Lists
// -------------------------------------------------------------------

export async function loadLists() {
  const lists = await api("/lists");
  listIndex.innerHTML = "";
  for (const l of lists) {
    const li = document.createElement("li");
    li.dataset.id = l.id;
    if (l.id === state.currentListId) li.classList.add("active");

    const nameSpan = document.createElement("span");
    nameSpan.className = "list-name";
    nameSpan.textContent = l.name;

    const delBtn = document.createElement("button");
    delBtn.className = "list-delete-btn";
    delBtn.textContent = "\u00d7";
    const isShared = l.owner && l.owner !== state.currentUserId;
    delBtn.title = isShared ? "Leave list" : "Delete list";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isShared) {
        leaveList(l.id, l.name);
      } else {
        deleteListById(l.id, l.name);
      }
    });

    if (l.owner && l.owner !== state.currentUserId) {
      const shared = document.createElement("span");
      shared.className = "list-shared-icon";
      shared.textContent = "\u{1F465}";
      shared.title = "Shared with you";
      nameSpan.prepend(shared);
    }
    li.append(nameSpan, delBtn);
    li.addEventListener("click", () => selectList(l.id));
    li.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      startListRename(li, l.id, l.name);
    });
    li.addEventListener("mousedown", (e) => {
      if (e.target.closest(".list-delete-btn")) return;
      onListMouseDown(e, li);
    });
    li.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showListContextMenu(e, l.id, l.name, l.owner);
    });
    if (mobileQuery.matches) {
      let lpTimer = null;
      li.addEventListener("touchstart", (te) => {
        lpTimer = setTimeout(() => {
          lpTimer = null;
          showListContextMenu(
            { preventDefault() {}, clientX: te.touches[0].clientX, clientY: te.touches[0].clientY },
            l.id, l.name, l.owner
          );
        }, 500);
      }, { passive: true });
      li.addEventListener("touchmove", () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } });
      li.addEventListener("touchend", () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } });
    }
    listIndex.appendChild(li);
  }
}

export function startListRename(li, listId, currentName) {
  li.innerHTML = "";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.className = "list-rename-input";
  inp.value = currentName;
  li.appendChild(inp);
  inp.focus();
  inp.select();
  function commit() {
    const name = inp.value.trim();
    if (name && name !== currentName) {
      api(`/lists/${listId}`, { method: "PATCH", body: { name } }).then(() => loadLists());
      if (listId === state.currentListId) listTitle.textContent = name;
    } else {
      loadLists();
    }
  }
  inp.addEventListener("blur", commit);
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
    if (e.key === "Escape") { inp.value = currentName; inp.blur(); }
    e.stopPropagation();
  });
  inp.addEventListener("click", (e) => e.stopPropagation());
}

export async function deleteListById(listId, name) {
  if (!confirm(`Delete "${name}"?`)) return;
  await api(`/lists/${listId}`, { method: "DELETE" });
  if (listId === state.currentListId) {
    state.currentListId = null;
    listView.classList.add("hidden");
    tagPane.classList.add("hidden");
    hidePaneDivider();
    emptyState.classList.remove("hidden");
  }
  await loadLists();
}

// List drag-and-drop reordering
function onListMouseDown(e, dragLi) {
  const startY = e.clientY;
  let started = false;
  let ghost = null;
  const items = Array.from(listIndex.children);
  const itemHeight = dragLi.getBoundingClientRect().height;
  const listRect = listIndex.getBoundingClientRect();

  function onMove(me) {
    const dy = Math.abs(me.clientY - startY);
    if (!started && dy >= 5) {
      started = true;
      document.body.style.userSelect = "none";
      ghost = document.createElement("div");
      ghost.className = "drag-ghost";
      ghost.style.width = dragLi.getBoundingClientRect().width + "px";
      ghost.textContent = dragLi.querySelector(".list-name")?.textContent || "";
      ghost.style.left = dragLi.getBoundingClientRect().left + "px";
      ghost.style.top = dragLi.getBoundingClientRect().top + "px";
      document.body.appendChild(ghost);
      dragLi.classList.add("drag-source");
    }
    if (!started) return;
    ghost.style.top = (me.clientY - (itemHeight / 2)) + "px";
    // Determine target position
    const relY = me.clientY - listRect.top + listIndex.scrollTop;
    let targetIdx = Math.round(relY / itemHeight);
    targetIdx = Math.max(0, Math.min(targetIdx, items.length - 1));
    const currentIdx = items.indexOf(dragLi);
    if (targetIdx !== currentIdx) {
      items.splice(currentIdx, 1);
      items.splice(targetIdx, 0, dragLi);
      listIndex.innerHTML = "";
      items.forEach(li => listIndex.appendChild(li));
    }
  }

  function onUp() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    if (started) {
      document.body.style.userSelect = "";
      if (ghost) ghost.remove();
      dragLi.classList.remove("drag-source");
      // Save new order
      const order = Array.from(listIndex.children).map(li => li.dataset.id);
      api("/me", { method: "PATCH", body: { list_order: order } });
    }
  }

  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

// View panel drag-and-drop reordering. Mirrors onListMouseDown. Sets
// _viewDragged so the click that follows a reorder doesn't also apply the
// view (which would clobber the user's current filters).
export function onViewMouseDown(e, dragLi) {
  if (e.button !== 0 || mobileQuery.matches) return;
  if (e.target.closest("button") || e.target.tagName === "INPUT") return;
  const startY = e.clientY;
  let started = false;
  let ghost = null;
  const items = Array.from(viewListEl.children);
  const itemHeight = dragLi.getBoundingClientRect().height;
  const listRect = viewListEl.getBoundingClientRect();

  function onMove(me) {
    const dy = Math.abs(me.clientY - startY);
    if (!started && dy >= 5) {
      started = true;
      document.body.style.userSelect = "none";
      ghost = document.createElement("div");
      ghost.className = "drag-ghost";
      ghost.style.width = dragLi.getBoundingClientRect().width + "px";
      ghost.textContent = dragLi.querySelector(".view-name")?.textContent || "";
      ghost.style.left = dragLi.getBoundingClientRect().left + "px";
      ghost.style.top = dragLi.getBoundingClientRect().top + "px";
      document.body.appendChild(ghost);
      dragLi.classList.add("drag-source");
    }
    if (!started) return;
    ghost.style.top = (me.clientY - (itemHeight / 2)) + "px";
    const relY = me.clientY - listRect.top + viewListEl.scrollTop;
    let targetIdx = Math.round(relY / itemHeight);
    targetIdx = Math.max(0, Math.min(targetIdx, items.length - 1));
    const currentIdx = items.indexOf(dragLi);
    if (targetIdx !== currentIdx) {
      items.splice(currentIdx, 1);
      items.splice(targetIdx, 0, dragLi);
      viewListEl.innerHTML = "";
      items.forEach((li) => viewListEl.appendChild(li));
    }
  }

  function onUp() {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    if (started) {
      document.body.style.userSelect = "";
      if (ghost) ghost.remove();
      dragLi.classList.remove("drag-source");
      // Reorder currentViews to match the new DOM order, then persist.
      const order = Array.from(viewListEl.children).map((li) => li.dataset.id);
      const orderMap = new Map(order.map((id, i) => [id, i]));
      state.currentViews.sort((a, b) => orderMap.get(a.id) - orderMap.get(b.id));
      saveViewsToServer();
      // Suppress the click that fires right after this mouseup.
      state._viewDragged = true;
      setTimeout(() => { state._viewDragged = false; }, 0);
    }
  }

  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

export async function selectList(id) {
  if (mobileQuery.matches) closePanels();
  state.currentListId = id;
  collapsedIds.clear();
  const data = await api(`/lists/${id}`);
  if (!data || data.error) {
    state.currentListId = null;
    listView.classList.add("hidden");
    tagPane.classList.add("hidden");
    hidePaneDivider();
    emptyState.classList.remove("hidden");
    await loadLists();
    return;
  }
  state.currentItems = data.items;
  state.currentTags = data.tags || [];
  state.currentViews = data.views || [];
  state.knownVersion = data.version ?? null;
  state.activeViewId = null;
  // Clear all filters and view state from previous list
  textFilters.length = 0;
  tagFilters.length = 0;
  state.currentSort = null;
  state._stashedSort = null;
  state.showActive = true;
  state.showDone = true;
  state.dateFilterActive = false;
  document.getElementById("btn-date-filter")?.classList.remove("active");
  selectedIds.clear();
  state.lastSelectedId = null;
  hiddenTagIds.clear();
  searchInput.value = "";
  // Restore last-used view if one was saved
  const savedViewId = data.active_view;
  if (savedViewId) {
    const savedView = state.currentViews.find((v) => v.id === savedViewId);
    if (savedView) {
      state.activeViewId = savedViewId;
      applyViewState(savedView);
    }
  }
  listTitle.textContent = data.name;
  emptyState.classList.add("hidden");
  listView.classList.remove("hidden");
  tagPane.classList.remove("hidden");
  showPaneDivider();
  renderFilterBar();
  renderItems();
  renderTagPane();
  renderViewPane();
  listIndex.querySelectorAll("li").forEach((li) => {
    li.classList.toggle("active", li.dataset.id === id);
  });
  if (state.currentItems.length === 0) {
    addItemAfter(null, 0);
  }
  startPolling();
}

export async function refreshItems() {
  const data = await api(`/lists/${state.currentListId}`);
  if (!data || data.error) return;
  state.currentItems = data.items;
  state.currentTags = data.tags || [];
  state.currentViews = data.views || [];
  state.knownVersion = data.version ?? null;
  renderItems();
  renderTagPane();
  renderViewPane();
}

// -------------------------------------------------------------------
// Import
// -------------------------------------------------------------------

const importModal = document.getElementById("import-modal");
const importText = document.getElementById("import-text");
const importNewBtn = document.getElementById("import-new-list");
const importCurrentBtn = document.getElementById("import-to-current");
const importCancelBtn = document.getElementById("import-cancel");
const btnTransferList = document.getElementById("btn-transfer-list");
const transferMenu = document.getElementById("transfer-menu");

function parseImportText(text) {
  const lines = text.split(/\r?\n/);
  const items = [];

  // Track indent levels by their whitespace amounts
  // Instead of a fixed indent unit, map observed whitespace to depth levels
  const indentStack = [0]; // stack of whitespace amounts, index = depth

  for (const line of lines) {
    if (line.trim() === "") continue;

    const leadingWs = line.match(/^(\s*)/)[1].replace(/\t/g, "    ");
    const wsLen = leadingWs.length;

    // Determine depth from whitespace
    let depth;
    if (wsLen === 0) {
      depth = 0;
      indentStack.length = 1;
    } else if (wsLen > indentStack[indentStack.length - 1]) {
      // More indented than previous — new depth level
      depth = indentStack.length;
      indentStack.push(wsLen);
    } else {
      // Find the matching or nearest depth level
      depth = indentStack.length - 1;
      for (let d = indentStack.length - 1; d >= 0; d--) {
        if (indentStack[d] <= wsLen) {
          depth = d;
          break;
        }
      }
      indentStack.length = depth + 1;
    }

    let rest = line.trim();

    // Strip bullet prefixes first (-, *, •, numbered, etc.)
    rest = rest.replace(/^[-*\u2022\u25e6\u25aa\u25b8\u25b9\u25ba>]\s+/, "");
    rest = rest.replace(/^[a-zA-Z0-9]+[.)]\s+/, "");

    // Then detect checkboxes: [x], [X], [ ], [-]
    let done = false;
    const cbMatch = rest.match(/^\[([xX])\]\s*/);
    if (cbMatch) {
      done = true;
      rest = rest.slice(cbMatch[0].length);
    } else {
      const cbEmpty = rest.match(/^\[[\s\-]\]\s*/);
      if (cbEmpty) rest = rest.slice(cbEmpty[0].length);
    }

    // Strip markdown strikethrough ~~text~~
    rest = rest.replace(/~~(.*?)~~/g, "$1");

    // Strip trailing markdown artifacts (e.g. double-space line breaks)
    rest = rest.trimEnd();

    if (rest === "") continue;

    items.push({ text: rest, depth, done });
  }
  return items;
}

async function doImport(targetListId, parsedItems) {
  await api(`/lists/${targetListId}/items/bulk-add`, {
    method: "POST",
    body: { items: parsedItems },
  });
}

// -------------------------------------------------------------------
// Export
// -------------------------------------------------------------------

function exportListAsMarkdown() {
  if (!state.currentListId || state.currentItems.length === 0) return;
  const lines = [];
  for (const item of state.currentItems) {
    const indent = "  ".repeat(item.depth);
    const checkbox = item.done ? "[x]" : "[ ]";
    let line = `${indent}- ${checkbox} ${item.text}`;
    // Append tag values
    const tagParts = [];
    for (const t of item.tags) {
      const def = state.currentTags.find((d) => d.id === t.id);
      if (!def) continue;
      tagParts.push(t.value != null ? `${def.name}: ${t.value}` : def.name);
    }
    if (tagParts.length > 0) line += `  [${tagParts.join(", ")}]`;
    lines.push(line);
  }
  const text = lines.join("\n");
  const blob = new Blob([text], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${listTitle.textContent.trim() || "list"}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

function showTransferMenu() {
  const rect = btnTransferList.getBoundingClientRect();
  transferMenu.style.left = rect.left + "px";
  transferMenu.style.top = (rect.bottom + 4) + "px";
  const exportItem = document.getElementById("transfer-export");
  exportItem.classList.toggle("disabled", !state.currentListId);
  transferMenu.classList.remove("hidden");
}

function hideTransferMenu() {
  transferMenu.classList.add("hidden");
}

// -------------------------------------------------------------------
// Import
// -------------------------------------------------------------------

function showImportModal() {
  importText.value = "";
  importText.disabled = false;
  importNewBtn.disabled = false;
  importNewBtn.textContent = "Import as new list";
  importCurrentBtn.disabled = !state.currentListId;
  importCurrentBtn.textContent = "Add to current list";
  importCancelBtn.disabled = false;
  importModal.classList.remove("hidden");
  importText.focus();
}

function hideImportModal() {
  importModal.classList.add("hidden");
}

function setImportBusy(busy, activeBtn) {
  importNewBtn.disabled = busy;
  importCurrentBtn.disabled = busy || !state.currentListId;
  importCancelBtn.disabled = busy;
  importText.disabled = busy;
  if (activeBtn) activeBtn.dataset.origText = activeBtn.textContent;
  if (busy && activeBtn) activeBtn.textContent = "Importing\u2026";
  if (!busy && activeBtn) activeBtn.textContent = activeBtn.dataset.origText;
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  btnNewList.addEventListener("click", () => {
    const li = document.createElement("li");
    li.className = "new-list-entry";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "list-rename-input";
    inp.placeholder = "New list name\u2026";
    li.appendChild(inp);
    listIndex.insertBefore(li, listIndex.firstChild);
    inp.focus();
    let committed = false;
    function commit() {
      if (committed) return;
      committed = true;
      const name = inp.value.trim();
      if (name) {
        api("/lists", { method: "POST", body: { name } }).then((data) => {
          loadLists();
          selectList(data.id);
        });
      } else {
        li.remove();
      }
    }
    inp.addEventListener("blur", commit);
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
      if (e.key === "Escape") { inp.value = ""; inp.blur(); }
      e.stopPropagation();
    });
  });

  listTitle.addEventListener("blur", async () => {
    if (!state.currentListId) return;
    const name = listTitle.textContent.trim();
    if (name) {
      await api(`/lists/${state.currentListId}`, { method: "PATCH", body: { name } });
      await loadLists();
    }
  });

  listTitle.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); listTitle.blur(); }
  });

  btnTransferList.addEventListener("click", (e) => {
    e.stopPropagation();
    if (transferMenu.classList.contains("hidden")) showTransferMenu();
    else hideTransferMenu();
  });

  document.getElementById("transfer-import").addEventListener("click", () => {
    hideTransferMenu();
    showImportModal();
  });

  document.getElementById("transfer-export").addEventListener("click", () => {
    if (!state.currentListId) return;
    hideTransferMenu();
    exportListAsMarkdown();
  });

  // Capture-phase mousedown: descendant click handlers that stopPropagation
  // (and, on desktop items, the onItemMouseDown/onUp dance that appears to
  // suppress the synthesized click entirely) can't prevent us from closing
  // the menu this way. mousedown fires reliably on every user interaction.
  document.addEventListener("mousedown", (e) => {
    if (transferMenu.classList.contains("hidden")) return;
    if (!transferMenu.contains(e.target) && e.target !== btnTransferList) {
      hideTransferMenu();
    }
  }, true);

  importCancelBtn.addEventListener("click", hideImportModal);
  importModal.addEventListener("click", (e) => {
    if (e.target === importModal && !importText.disabled) hideImportModal();
  });

  importNewBtn.addEventListener("click", async () => {
    const parsed = parseImportText(importText.value);
    if (parsed.length === 0) return;
    const name = prompt("List name:", "Imported list");
    if (!name) return;
    setImportBusy(true, importNewBtn);
    const list = await api("/lists", { method: "POST", body: { name } });
    await doImport(list.id, parsed);
    setImportBusy(false, importNewBtn);
    hideImportModal();
    await loadLists();
    selectList(list.id);
  });

  importCurrentBtn.addEventListener("click", async () => {
    if (!state.currentListId) return;
    const parsed = parseImportText(importText.value);
    if (parsed.length === 0) return;
    setImportBusy(true, importCurrentBtn);
    await doImport(state.currentListId, parsed);
    setImportBusy(false, importCurrentBtn);
    hideImportModal();
    await refreshItems();
  });
}
