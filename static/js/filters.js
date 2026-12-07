// -------------------------------------------------------------------
// Search / Filtering
// -------------------------------------------------------------------

function hasActiveFilters() {
  return textFilters.length > 0 || tagFilters.length > 0 || !(showActive && showDone) || dateFilterActive;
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
  if (item.done && !showDone) return false;
  if (!item.done && !showActive) return false;
  if (dateFilterActive && !itemHasDateTag(item)) return false;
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

function computeFilterVisibility() {
  // Returns a Map of index -> "match" | "ancestor" | "hidden"
  const vis = new Map();
  if (!hasActiveFilters()) return vis;

  // First pass: mark matches
  for (let i = 0; i < currentItems.length; i++) {
    vis.set(i, itemMatchesFilters(currentItems[i]) ? "match" : "hidden");
  }
  // Second pass: mark ancestors of matches as visible
  for (let i = 0; i < currentItems.length; i++) {
    if (vis.get(i) !== "match") continue;
    // Walk backwards to find ancestors
    let targetDepth = currentItems[i].depth;
    for (let j = i - 1; j >= 0 && targetDepth > 0; j--) {
      if (currentItems[j].depth < targetDepth) {
        if (vis.get(j) === "hidden") vis.set(j, "ancestor");
        targetDepth = currentItems[j].depth;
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

function getSortedItems() {
  if (!currentSort) return currentItems;

  // Group items into blocks: each item at a given depth with all deeper items following it
  const blocks = [];
  let i = 0;
  while (i < currentItems.length) {
    const blockDepth = currentItems[i].depth;
    const block = [currentItems[i]];
    i++;
    while (i < currentItems.length && currentItems[i].depth > blockDepth) {
      block.push(currentItems[i]);
      i++;
    }
    blocks.push(block);
  }

  const { direction } = currentSort;
  const valueFor =
    currentSort.type === "date" ? (item) => earliestDateTagValue(item)
    : currentSort.type === "done" ? (item) => (item.done ? 1 : 0)
    : (item) => itemTagValue(item, currentSort.tagId);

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

function toggleSort(tagId) {
  // User made a deliberate sort choice — drop any stash so toggling the
  // date filter off won't revert away from their pick.
  _stashedSort = null;
  if (!currentSort || currentSort.tagId !== tagId) {
    currentSort = { tagId, direction: "asc" };
  } else if (currentSort.direction === "asc") {
    currentSort = { tagId, direction: "desc" };
  } else {
    currentSort = null;
  }
  markActiveViewDirty();
  renderItems();
  renderTagPane();
  scrollToItem(lastSelectedId);
}

function renderFilterBar() {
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
      scrollToItem(lastSelectedId);
    });
    filterBar.appendChild(bubble);
  }

  for (let fi = 0; fi < tagFilters.length; fi++) {
    const { tagId, condition, exclude } = tagFilters[fi];
    const tagDef = currentTags.find((t) => t.id === tagId);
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
      scrollToItem(lastSelectedId);
    });
    bubble.addEventListener("click", () => {
      if (clickTimer) clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = null;
        tagFilters[filterIdx] = { tagId, condition, exclude: !exclude };
        markActiveViewDirty();
        renderFilterBar();
        renderItems();
        scrollToItem(lastSelectedId);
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
        scrollToItem(lastSelectedId);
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
    for (const item of currentItems) {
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
      scrollToItem(lastSelectedId);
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

// Sync the Active/Done toggle buttons and the completion-sort button to
// current state. Cheap; safe to call from renderItems.
function syncCompletionUI() {
  const activeBtn = document.querySelector('.comp-btn[data-mode="active"]');
  const doneBtn = document.querySelector('.comp-btn[data-mode="done"]');
  if (activeBtn) activeBtn.classList.toggle("active", showActive);
  if (doneBtn) doneBtn.classList.toggle("active", showDone);
  const sortBtn = document.getElementById("btn-completion-sort");
  if (sortBtn) {
    const isDoneSort = currentSort && currentSort.type === "done";
    const dir = isDoneSort ? currentSort.direction : null;
    sortBtn.classList.toggle("active", !!isDoneSort);
    sortBtn.textContent = dir === "asc" ? "✓▲" : dir === "desc" ? "✓▼" : "✓↕";
    sortBtn.title = dir === "asc" ? "Completed items last (click to flip)"
      : dir === "desc" ? "Completed items first (click to clear)"
      : "Sort by completion status";
  }
}

document.querySelectorAll(".comp-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode;
    if (mode === "active") showActive = !showActive;
    else if (mode === "done") showDone = !showDone;
    // Never allow "nothing shows" via clicks — flip the opposing toggle on.
    if (!showActive && !showDone) {
      if (mode === "active") showDone = true;
      else showActive = true;
    }
    markActiveViewDirty();
    syncCompletionUI();
    renderItems();
    scrollToItem(lastSelectedId);
  });
});

document.getElementById("btn-completion-sort").addEventListener("click", () => {
  // Cycle: off → completed-last (asc) → completed-first (desc) → off.
  // Mutually exclusive with tag/date sorts, matching the single-sort model.
  _stashedSort = null;
  if (!currentSort || currentSort.type !== "done") {
    currentSort = { type: "done", direction: "asc" };
  } else if (currentSort.direction === "asc") {
    currentSort = { type: "done", direction: "desc" };
  } else {
    currentSort = null;
  }
  markActiveViewDirty();
  syncCompletionUI();
  renderItems();
  renderTagPane();
  scrollToItem(lastSelectedId);
});

document.getElementById("btn-date-filter").addEventListener("click", () => {
  dateFilterActive = !dateFilterActive;
  document.getElementById("btn-date-filter").classList.toggle("active", dateFilterActive);
  if (dateFilterActive) {
    _stashedSort = currentSort;
    currentSort = { type: "date", direction: "asc" };
  } else {
    currentSort = _stashedSort;
    _stashedSort = null;
  }
  markActiveViewDirty();
  renderItems();
  renderTagPane();
  scrollToItem(lastSelectedId);
});

function toggleTagFilter(tagId) {
  tagFilters.push({ tagId, condition: null, exclude: false });
  markActiveViewDirty();
  renderFilterBar();
  renderItems();
  renderTagPane();
  scrollToItem(lastSelectedId);
}

