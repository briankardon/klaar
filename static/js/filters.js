import { selectedIds, state, tagFilters, textFilters } from "./state.js";
import { filterBar, friendlyDate, itemHasTag, itemTagValue, searchInput } from "./core.js";
import { applySelectionStyles } from "./selection.js";
import { renderItems, scrollToItem } from "./items.js";
import { renderTagPane } from "./tags.js";
import { markActiveViewDirty } from "./views.js";

// -------------------------------------------------------------------
// Search / Filtering
// -------------------------------------------------------------------

export function hasActiveFilters() {
  return textFilters.length > 0 || tagFilters.length > 0 || !(state.showActive && state.showDone) || state.dateFilterActive;
}

function itemHasDateTag(item) {
  return item.tags.some((t) => friendlyDate(t.value) != null);
}

function smartCompare(a, b) {
  const na = Number(a), nb = Number(b);
  if (!isNaN(na) && !isNaN(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}

function matchesCondition(itemValue, condition) {
  if (!condition) return true; // no condition = presence only
  const m = condition.match(/^(>=|<=|!=|>|<|=)(.*)$/);
  if (m) {
    const [, op, val] = m;
    if (itemValue == null) return false;
    const cmp = smartCompare(itemValue, val);
    if (op === "=") return cmp === 0;
    if (op === "!=") return cmp !== 0;
    if (op === ">") return cmp > 0;
    if (op === "<") return cmp < 0;
    if (op === ">=") return cmp >= 0;
    if (op === "<=") return cmp <= 0;
  }
  // No operator prefix: substring/contains match
  if (itemValue == null) return false;
  return String(itemValue).toLowerCase().includes(condition.toLowerCase());
}

function itemMatchesFilters(item) {
  if (selectedIds.has(item.id)) return true;
  if (item.done && !state.showDone) return false;
  if (!item.done && !state.showActive) return false;
  if (state.dateFilterActive && !itemHasDateTag(item)) return false;
  for (const f of textFilters) {
    if (!f.regex.test(item.text)) return false;
  }
  for (const { tagId, condition, exclude } of tagFilters) {
    if (exclude) {
      // Exclude mode: hide items that HAVE this tag (with optional condition)
      if (condition) {
        if (itemHasTag(item, tagId) && matchesCondition(itemTagValue(item, tagId), condition)) return false;
      } else {
        if (itemHasTag(item, tagId)) return false;
      }
    } else {
      if (!itemHasTag(item, tagId)) return false;
      if (condition && !matchesCondition(itemTagValue(item, tagId), condition)) return false;
    }
  }
  return true;
}

export function computeFilterVisibility() {
  // Returns a Map of index -> "match" | "ancestor" | "hidden"
  const vis = new Map();
  if (!hasActiveFilters()) return vis;

  // First pass: mark matches
  for (let i = 0; i < state.currentItems.length; i++) {
    vis.set(i, itemMatchesFilters(state.currentItems[i]) ? "match" : "hidden");
  }
  // Second pass: mark ancestors of matches as visible
  for (let i = 0; i < state.currentItems.length; i++) {
    if (vis.get(i) !== "match") continue;
    // Walk backwards to find ancestors
    let targetDepth = state.currentItems[i].depth;
    for (let j = i - 1; j >= 0 && targetDepth > 0; j--) {
      if (state.currentItems[j].depth < targetDepth) {
        if (vis.get(j) === "hidden") vis.set(j, "ancestor");
        targetDepth = state.currentItems[j].depth;
      }
    }
  }
  return vis;
}

function earliestDateTagValue(item) {
  let earliest = null;
  for (const t of item.tags) {
    if (friendlyDate(t.value) != null && (earliest == null || t.value < earliest)) {
      earliest = t.value;
    }
  }
  return earliest;
}

export function getSortedItems() {
  if (!state.currentSort) return state.currentItems;

  // Group items into blocks: each item at a given depth with all deeper items following it
  const blocks = [];
  let i = 0;
  while (i < state.currentItems.length) {
    const blockDepth = state.currentItems[i].depth;
    const block = [state.currentItems[i]];
    i++;
    while (i < state.currentItems.length && state.currentItems[i].depth > blockDepth) {
      block.push(state.currentItems[i]);
      i++;
    }
    blocks.push(block);
  }

  const { direction } = state.currentSort;
  const valueFor =
    state.currentSort.type === "date" ? (item) => earliestDateTagValue(item)
    : state.currentSort.type === "done" ? (item) => (item.done ? 1 : 0)
    : (item) => itemTagValue(item, state.currentSort.tagId);

  // Sort blocks by the lead item's sort value
  blocks.sort((a, b) => {
    const aVal = valueFor(a[0]);
    const bVal = valueFor(b[0]);
    // Items without a value sort to end
    if (aVal == null && bVal == null) return 0;
    if (aVal == null) return 1;
    if (bVal == null) return -1;
    const cmp = smartCompare(aVal, bVal);
    return direction === "desc" ? -cmp : cmp;
  });

  return blocks.flat();
}

export function toggleSort(tagId) {
  // User made a deliberate sort choice — drop any stash so toggling the
  // date filter off won't revert away from their pick.
  state._stashedSort = null;
  if (!state.currentSort || state.currentSort.tagId !== tagId) {
    state.currentSort = { tagId, direction: "asc" };
  } else if (state.currentSort.direction === "asc") {
    state.currentSort = { tagId, direction: "desc" };
  } else {
    state.currentSort = null;
  }
  markActiveViewDirty();
  renderItems();
  renderTagPane();
  scrollToItem(state.lastSelectedId);
}

export function renderFilterBar() {
  filterBar.innerHTML = "";
  if (!hasActiveFilters()) {
    filterBar.classList.add("hidden");
    return;
  }
  filterBar.classList.remove("hidden");

  for (let i = 0; i < textFilters.length; i++) {
    const f = textFilters[i];
    const bubble = document.createElement("span");
    bubble.className = "filter-bubble filter-bubble-text";
    const labelSpan = document.createElement("span");
    labelSpan.textContent = f.pattern;
    const xSpan = document.createElement("span");
    xSpan.className = "filter-x";
    xSpan.textContent = "\u00d7";
    bubble.append(labelSpan, xSpan);
    bubble.title = "Click to remove filter";
    bubble.addEventListener("click", () => {
      textFilters.splice(i, 1);
      markActiveViewDirty();
      renderFilterBar();
      renderItems();
      scrollToItem(state.lastSelectedId);
    });
    filterBar.appendChild(bubble);
  }

  for (let fi = 0; fi < tagFilters.length; fi++) {
    const { tagId, condition, exclude } = tagFilters[fi];
    const tagDef = state.currentTags.find((t) => t.id === tagId);
    if (!tagDef) continue;
    const bubble = document.createElement("span");
    bubble.className = "filter-bubble filter-bubble-tag";
    if (exclude) {
      bubble.style.background = "transparent";
      bubble.style.border = `2px solid ${tagDef.color}`;
      bubble.style.color = tagDef.color;
    } else {
      bubble.style.background = tagDef.color;
    }
    const label = condition ? `${tagDef.name} ${condition}` : tagDef.name;
    const labelSpan = document.createElement("span");
    labelSpan.textContent = label;
    const xSpan = document.createElement("span");
    xSpan.className = "filter-x";
    xSpan.textContent = "\u00d7";
    bubble.append(labelSpan, xSpan);
    bubble.title = "Click: toggle include/exclude / Double-click: set condition";
    let clickTimer = null;
    const filterIdx = fi;
    xSpan.addEventListener("click", (e) => {
      e.stopPropagation();
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
      tagFilters.splice(filterIdx, 1);
      markActiveViewDirty();
      renderFilterBar();
      renderItems();
      renderTagPane();
      scrollToItem(state.lastSelectedId);
    });
    bubble.addEventListener("click", () => {
      if (clickTimer) clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = null;
        tagFilters[filterIdx] = { tagId, condition, exclude: !exclude };
        markActiveViewDirty();
        renderFilterBar();
        renderItems();
        scrollToItem(state.lastSelectedId);
      }, 250);
    });
    bubble.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
      bubble.textContent = tagDef.name + " ";
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "tag-value-input";
      inp.value = condition || "";
      inp.size = Math.max(3, inp.value.length + 1);
      inp.placeholder = "e.g. >5, =Alice";
      bubble.appendChild(inp);
      inp.focus();
      inp.select();
      inp.addEventListener("input", () => {
        inp.size = Math.max(3, inp.value.length + 1);
      });
      function commitFilter() {
        const val = inp.value.trim() || null;
        tagFilters[filterIdx] = { tagId, condition: val };
        markActiveViewDirty();
        renderFilterBar();
        renderItems();
        scrollToItem(state.lastSelectedId);
      }
      inp.addEventListener("blur", commitFilter);
      inp.addEventListener("keydown", (ke) => {
        if (ke.key === "Enter") { ke.preventDefault(); inp.blur(); }
        if (ke.key === "Escape") { inp.value = condition || ""; inp.blur(); }
        ke.stopPropagation();
      });
    });
    filterBar.appendChild(bubble);
  }
}

// Sync the Active/Done toggle buttons and the completion-sort button to
// current state. Cheap; safe to call from renderItems.
export function syncCompletionUI() {
  const activeBtn = document.querySelector('.comp-btn[data-mode="active"]');
  const doneBtn = document.querySelector('.comp-btn[data-mode="done"]');
  if (activeBtn) activeBtn.classList.toggle("active", state.showActive);
  if (doneBtn) doneBtn.classList.toggle("active", state.showDone);
  const sortBtn = document.getElementById("btn-completion-sort");
  if (sortBtn) {
    const isDoneSort = state.currentSort && state.currentSort.type === "done";
    const dir = isDoneSort ? state.currentSort.direction : null;
    sortBtn.classList.toggle("active", !!isDoneSort);
    sortBtn.textContent = dir === "asc" ? "✓▲" : dir === "desc" ? "✓▼" : "✓↕";
    sortBtn.title = dir === "asc" ? "Completed items last (click to flip)"
      : dir === "desc" ? "Completed items first (click to clear)"
      : "Sort by completion status";
  }
}

export function toggleTagFilter(tagId) {
  tagFilters.push({ tagId, condition: null, exclude: false });
  markActiveViewDirty();
  renderFilterBar();
  renderItems();
  renderTagPane();
  scrollToItem(state.lastSelectedId);
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  searchInput.addEventListener("input", () => {
    const val = searchInput.value.trim();
    if (!val) {
      selectedIds.clear();
      applySelectionStyles();
      return;
    }
    try {
      const re = new RegExp(val, "i");
      selectedIds.clear();
      for (const item of state.currentItems) {
        if (re.test(item.text)) selectedIds.add(item.id);
      }
      applySelectionStyles();
    } catch (e) {
      // Invalid regex in progress, ignore
    }
  });

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const val = searchInput.value.trim();
      if (!val) return;
      try {
        const re = new RegExp(val, "i");
        textFilters.push({ pattern: val, regex: re });
        markActiveViewDirty();
        searchInput.value = "";
        selectedIds.clear();
        renderFilterBar();
        renderItems();
        scrollToItem(state.lastSelectedId);
      } catch (err) {
        // Invalid regex, don't create filter
      }
      return;
    }
    if (e.key === "Escape") {
      searchInput.value = "";
      selectedIds.clear();
      applySelectionStyles();
      searchInput.blur();
    }
  });

  document.querySelectorAll(".comp-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      if (mode === "active") state.showActive = !state.showActive;
      else if (mode === "done") state.showDone = !state.showDone;
      // Never allow "nothing shows" via clicks — flip the opposing toggle on.
      if (!state.showActive && !state.showDone) {
        if (mode === "active") state.showDone = true;
        else state.showActive = true;
      }
      markActiveViewDirty();
      syncCompletionUI();
      renderItems();
      scrollToItem(state.lastSelectedId);
    });
  });

  document.getElementById("btn-completion-sort").addEventListener("click", () => {
    // Cycle: off → completed-last (asc) → completed-first (desc) → off.
    // Mutually exclusive with tag/date sorts, matching the single-sort model.
    state._stashedSort = null;
    if (!state.currentSort || state.currentSort.type !== "done") {
      state.currentSort = { type: "done", direction: "asc" };
    } else if (state.currentSort.direction === "asc") {
      state.currentSort = { type: "done", direction: "desc" };
    } else {
      state.currentSort = null;
    }
    markActiveViewDirty();
    syncCompletionUI();
    renderItems();
    renderTagPane();
    scrollToItem(state.lastSelectedId);
  });

  document.getElementById("btn-date-filter").addEventListener("click", () => {
    state.dateFilterActive = !state.dateFilterActive;
    document.getElementById("btn-date-filter").classList.toggle("active", state.dateFilterActive);
    if (state.dateFilterActive) {
      state._stashedSort = state.currentSort;
      state.currentSort = { type: "date", direction: "asc" };
    } else {
      state.currentSort = state._stashedSort;
      state._stashedSort = null;
    }
    markActiveViewDirty();
    renderItems();
    renderTagPane();
    scrollToItem(state.lastSelectedId);
  });
}
