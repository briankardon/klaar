import { hiddenTagIds, selectedIds, state, tagFilters } from "./state.js";
import {
  addTagToItem, api, btnNewTag, itemHasTag, removeTagFromItemData, tagListEl,
} from "./core.js";
import { getChildRange } from "./selection.js";
import { renderItems } from "./items.js";
import { onMutationFailed, settleMutation } from "./mutations.js";
import { toggleSort, toggleTagFilter } from "./filters.js";
import { markActiveViewDirty } from "./views.js";
import { DRAG_THRESHOLD } from "./drag.js";

// -------------------------------------------------------------------
// Tags
// -------------------------------------------------------------------

export function renderTagPane() {
  tagListEl.innerHTML = "";
  for (const tag of state.currentTags) {
    const li = document.createElement("li");
    li.className = "tag-entry" + (hiddenTagIds.has(tag.id) ? " tag-hidden" : "");

    // Color dot (click to change color)
    const dot = document.createElement("span");
    dot.className = "tag-color-dot";
    dot.style.background = tag.color;
    dot.title = "Change color";
    dot.addEventListener("click", () => {
      const input = document.createElement("input");
      input.type = "color";
      input.value = tag.color;
      input.style.position = "absolute";
      input.style.opacity = "0";
      document.body.appendChild(input);
      input.addEventListener("input", () => {
        updateTag(tag.id, { color: input.value });
      });
      input.addEventListener("change", () => input.remove());
      input.click();
    });

    // Tag name (double-click to rename)
    const name = document.createElement("span");
    name.className = "tag-name";
    name.textContent = tag.name;
    name.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "list-rename-input";
      inp.value = tag.name;
      name.replaceWith(inp);
      inp.focus();
      inp.select();
      function commit() {
        const val = inp.value.trim();
        if (val && val !== tag.name) {
          updateTag(tag.id, { name: val });
        } else {
          renderTagPane();
        }
      }
      inp.addEventListener("blur", commit);
      inp.addEventListener("keydown", (ke) => {
        if (ke.key === "Enter") { ke.preventDefault(); inp.blur(); }
        if (ke.key === "Escape") { inp.value = tag.name; inp.blur(); }
        ke.stopPropagation();
      });
      inp.addEventListener("click", (ce) => ce.stopPropagation());
      inp.addEventListener("mousedown", (me) => me.stopPropagation());
    });

    // Visibility toggle
    const visBtn = document.createElement("button");
    visBtn.className = "tag-visibility-btn";
    visBtn.textContent = hiddenTagIds.has(tag.id) ? "\u25cb" : "\u25cf";
    visBtn.title = hiddenTagIds.has(tag.id) ? "Show" : "Hide";
    visBtn.addEventListener("click", () => {
      if (hiddenTagIds.has(tag.id)) hiddenTagIds.delete(tag.id);
      else hiddenTagIds.add(tag.id);
      markActiveViewDirty();
      renderTagPane();
      renderItems();
    });

    // Sort toggle
    const sortBtn = document.createElement("button");
    const isSorted = state.currentSort && state.currentSort.tagId === tag.id;
    const sortDir = isSorted ? state.currentSort.direction : null;
    sortBtn.className = "tag-sort-btn" + (isSorted ? " active" : "");
    sortBtn.textContent = sortDir === "asc" ? "\u25b2" : sortDir === "desc" ? "\u25bc" : "\u2195";
    sortBtn.title = isSorted ? `Sorted ${sortDir} (click to cycle)` : "Sort by this tag";
    sortBtn.addEventListener("click", () => toggleSort(tag.id));

    // Filter toggle
    const filterBtn = document.createElement("button");
    const hasFilter = tagFilters.some((f) => f.tagId === tag.id);
    filterBtn.className = "tag-filter-btn" + (hasFilter ? " active" : "");
    filterBtn.textContent = "\u25e2";
    filterBtn.title = hasFilter ? "Click: add another / remove via bubble" : "Filter by this tag";
    filterBtn.addEventListener("click", () => toggleTagFilter(tag.id));

    // Delete button
    const delBtn = document.createElement("button");
    delBtn.className = "tag-delete-btn";
    delBtn.textContent = "\u00d7";
    delBtn.title = "Delete tag";
    delBtn.addEventListener("click", () => deleteTag(tag.id));

    li.append(dot, name, sortBtn, filterBtn, visBtn, delBtn);

    // Drag to reorder / click to toggle tag on items
    li.addEventListener("mousedown", (e) => {
      if (e.target === dot || e.target === visBtn || e.target === delBtn || e.target === filterBtn || e.target === sortBtn) return;
      onTagMouseDown(e, tag.id);
    });

    tagListEl.appendChild(li);
  }
}

let tagDragState = null;

function onTagMouseDown(e, tagId) {
  const startY = e.clientY;
  let started = false;

  function onMove(me) {
    const dy = Math.abs(me.clientY - startY);
    if (!started && dy >= DRAG_THRESHOLD) {
      started = true;
      document.body.style.userSelect = "none";
      const srcIdx = state.currentTags.findIndex(t => t.id === tagId);
      const sourceEl = tagListEl.children[srcIdx];
      const rect = sourceEl.getBoundingClientRect();

      // Create ghost
      const ghost = document.createElement("div");
      ghost.className = "drag-ghost";
      ghost.style.width = rect.width + "px";
      const ghostDot = document.createElement("span");
      ghostDot.className = "tag-color-dot";
      ghostDot.style.background = state.currentTags[srcIdx].color;
      ghost.append(ghostDot, state.currentTags[srcIdx].name);
      ghost.style.left = rect.left + "px";
      ghost.style.top = rect.top + "px";
      document.body.appendChild(ghost);

      sourceEl.classList.add("tag-drag-source");
      tagDragState = { tagId, ghost, offsetY: startY - rect.top };
    }
    if (started) onTagDragMove(me);
  }

  function onUp(ue) {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.style.userSelect = "";
    if (started) {
      onTagDragEnd();
    } else if (ue.ctrlKey) {
      toggleTagOnItemsWithHierarchy(tagId);
    } else {
      toggleTagOnItems(tagId);
    }
  }

  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function onTagDragMove(e) {
  if (!tagDragState) return;
  const { ghost, offsetY } = tagDragState;
  const listRect = tagListEl.getBoundingClientRect();
  ghost.style.left = listRect.left + "px";
  ghost.style.top = (e.clientY - offsetY) + "px";

  const tagEntries = Array.from(tagListEl.querySelectorAll(".tag-entry"));
  const relY = e.clientY - listRect.top;
  const entryHeight = tagEntries.length > 0 ? tagEntries[0].offsetHeight : 26;
  let targetRow = Math.round(relY / entryHeight);
  targetRow = Math.max(0, Math.min(targetRow, state.currentTags.length));

  const srcIdx = state.currentTags.findIndex((t) => t.id === tagDragState.tagId);
  if (srcIdx === -1 || targetRow === srcIdx) return;

  const [moved] = state.currentTags.splice(srcIdx, 1);
  const insertIdx = targetRow > srcIdx ? targetRow - 1 : targetRow;
  state.currentTags.splice(insertIdx, 0, moved);

  renderTagPane();
  renderItems();

  // Re-mark source
  const newSrc = tagListEl.querySelector(`.tag-entry:nth-child(${state.currentTags.findIndex(t => t.id === tagDragState.tagId) + 1})`);
  if (newSrc) newSrc.classList.add("tag-drag-source");
}

function onTagDragEnd() {
  if (!tagDragState) return;
  tagDragState.ghost.remove();
  const tagId = tagDragState.tagId;
  tagDragState = null;

  renderTagPane();
  renderItems();

  // Send new order to server
  api(`/lists/${state.currentListId}/tags/reorder`, {
    method: "POST",
    body: { order: state.currentTags.map((t) => t.id) },
  }).then(settleMutation, onMutationFailed);
}

function getTargetItems() {
  if (selectedIds.size > 0) return [...selectedIds];
  const focused = document.activeElement?.closest?.(".item");
  return focused ? [focused.dataset.id] : [];
}

function toggleTagOnItems(tagId) {
  const targetIds = getTargetItems();
  if (targetIds.length === 0) return;

  const targets = state.currentItems.filter((it) => targetIds.includes(it.id));
  const allHave = targets.every((it) => itemHasTag(it, tagId));
  const updates = [];
  for (const it of targets) {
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
}

export function removeTagFromItemById(itemId, tagId) {
  const item = state.currentItems.find((it) => it.id === itemId);
  if (!item) return;
  removeTagFromItemData(item, tagId);
  renderItems();
  api(`/lists/${state.currentListId}/items/${itemId}`, {
    method: "PATCH",
    body: { tags: item.tags },
  }).then(settleMutation, onMutationFailed);
}

export function removeTagFromHierarchy(index, tagId) {
  const [start, end] = getChildRange(index);
  const block = [state.currentItems[index], ...state.currentItems.slice(start, end)];
  const updates = [];
  for (const it of block) {
    removeTagFromItemData(it, tagId);
    updates.push({ id: it.id, tags: [...it.tags] });
  }
  renderItems();
  api(`/lists/${state.currentListId}/items`, {
    method: "PATCH",
    body: { updates },
  }).then(settleMutation, onMutationFailed);
}

function getHierarchyItems(targetIds) {
  const allIds = new Set();
  for (const id of targetIds) {
    const idx = state.currentItems.findIndex((it) => it.id === id);
    if (idx === -1) continue;
    allIds.add(id);
    const [start, end] = getChildRange(idx);
    for (let j = start; j < end; j++) allIds.add(state.currentItems[j].id);
  }
  return state.currentItems.filter((it) => allIds.has(it.id));
}

function toggleTagOnItemsWithHierarchy(tagId) {
  const targetIds = getTargetItems();
  if (targetIds.length === 0) return;

  const targets = getHierarchyItems(targetIds);
  const allHave = targets.every((it) => itemHasTag(it, tagId));
  const updates = [];
  for (const it of targets) {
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
}

function updateTag(tagId, fields) {
  const tag = state.currentTags.find((t) => t.id === tagId);
  if (tag) {
    if ("name" in fields) tag.name = fields.name;
    if ("color" in fields) tag.color = fields.color;
    renderTagPane();
    renderItems();
  }
  api(`/lists/${state.currentListId}/tags/${tagId}`, {
    method: "PATCH",
    body: fields,
  }).then(settleMutation, onMutationFailed);
}

function deleteTag(tagId) {
  state.currentTags = state.currentTags.filter((t) => t.id !== tagId);
  for (const item of state.currentItems) {
    removeTagFromItemData(item, tagId);
  }
  hiddenTagIds.delete(tagId);
  renderTagPane();
  renderItems();
  api(`/lists/${state.currentListId}/tags/${tagId}`, { method: "DELETE" })
    .then(settleMutation, onMutationFailed);
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  btnNewTag.addEventListener("click", () => {
    const li = document.createElement("li");
    li.className = "tag-entry";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "list-rename-input";
    inp.placeholder = "Tag name\u2026";
    li.appendChild(inp);
    tagListEl.insertBefore(li, tagListEl.firstChild);
    inp.focus();
    let committed = false;
    function commit() {
      if (committed) return;
      committed = true;
      const name = inp.value.trim();
      if (name) {
        api(`/lists/${state.currentListId}/tags`, {
          method: "POST",
          body: { name },
        }).then((tag) => {
          if (tag && !tag.error) {
            state.currentTags.push(tag);
            renderTagPane();
            renderItems();
          }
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
}
