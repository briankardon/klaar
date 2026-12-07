import { hiddenTagIds, state, tagFilters, textFilters } from "./state.js";
import { api, searchInput } from "./core.js";
import { onViewMouseDown } from "./lists.js";
import { renderItems, scrollToItem } from "./items.js";
import { renderFilterBar, syncCompletionUI } from "./filters.js";
import { renderTagPane } from "./tags.js";

// -------------------------------------------------------------------
// Views
// -------------------------------------------------------------------

export const viewListEl = document.getElementById("view-list");
const btnSaveView = document.getElementById("btn-save-view");

export function markActiveViewDirty() {
  // The user just diverged the live filter/sort state from the active view.
  // Clear the active marker so the views pane reflects reality and a click
  // on the formerly-active view re-applies it instead of toggling off (which
  // would be a no-op the user can't see, requiring a confusing second click).
  if (state.activeViewId !== null) {
    state.activeViewId = null;
    saveActiveViewToServer();
    renderViewPane();
  }
}

function captureViewState() {
  return {
    textFilters: textFilters.map((f) => f.pattern),
    tagFilters: tagFilters.map((f) => ({ tagId: f.tagId, condition: f.condition, exclude: f.exclude || false })),
    showActive: state.showActive,
    showDone: state.showDone,
    dateFilterActive: state.dateFilterActive,
    sort: state.currentSort ? { ...state.currentSort } : null,
    hiddenTagIds: [...hiddenTagIds],
  };
}

export function applyViewState(view) {
  // Validate tag references still exist
  const validTagIds = new Set(state.currentTags.map((t) => t.id));

  textFilters.length = 0;
  for (const pattern of (view.textFilters || [])) {
    try {
      textFilters.push({ pattern, regex: new RegExp(pattern, "i") });
    } catch (e) {}
  }

  tagFilters.length = 0;
  for (const f of (view.tagFilters || [])) {
    if (validTagIds.has(f.tagId)) {
      tagFilters.push({ tagId: f.tagId, condition: f.condition, exclude: f.exclude || false });
    }
  }

  // Completion filter: new views store showActive/showDone; migrate old
  // views that stored completionFilter ("all"/"active"/"done").
  if ("showActive" in view || "showDone" in view) {
    state.showActive = view.showActive !== false;
    state.showDone = view.showDone !== false;
  } else {
    const cf = view.completionFilter || "all";
    state.showActive = cf === "all" || cf === "active";
    state.showDone = cf === "all" || cf === "done";
  }
  if (!state.showActive && !state.showDone) { state.showActive = true; state.showDone = true; }

  state.dateFilterActive = !!view.dateFilterActive;
  document.getElementById("btn-date-filter").classList.toggle("active", state.dateFilterActive);

  if (view.sort && (view.sort.type === "date" || view.sort.type === "done")) {
    state.currentSort = { type: view.sort.type, direction: view.sort.direction || "asc" };
  } else if (view.sort && validTagIds.has(view.sort.tagId)) {
    state.currentSort = { tagId: view.sort.tagId, direction: view.sort.direction };
  } else {
    state.currentSort = null;
  }
  state._stashedSort = null;
  syncCompletionUI();

  hiddenTagIds.clear();
  for (const id of (view.hiddenTagIds || [])) {
    if (validTagIds.has(id)) hiddenTagIds.add(id);
  }

  renderFilterBar();
  renderItems();
  renderTagPane();
  scrollToItem(state.lastSelectedId);
}

export function saveViewsToServer() {
  api(`/lists/${state.currentListId}`, {
    method: "PATCH",
    body: { views: state.currentViews },
  });
}

function saveActiveViewToServer() {
  api(`/lists/${state.currentListId}`, {
    method: "PATCH",
    body: { active_view: state.activeViewId },
  });
}

export function renderViewPane() {
  viewListEl.innerHTML = "";
  for (const view of state.currentViews) {
    const li = document.createElement("li");
    li.className = "view-entry";
    li.dataset.id = view.id;
    li.addEventListener("mousedown", (e) => onViewMouseDown(e, li));

    const marker = document.createElement("span");
    marker.className = "view-active-marker";
    if (state.activeViewId === view.id) {
      marker.textContent = "\u{1F453}";
      marker.title = "Currently applied";
    }

    const name = document.createElement("span");
    name.className = "view-name";
    name.textContent = view.name;

    // Overwrite view with current state
    const saveBtn = document.createElement("button");
    saveBtn.className = "view-save-btn";
    saveBtn.textContent = "\u21bb";
    saveBtn.title = "Overwrite with current state";
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      Object.assign(view, captureViewState());
      saveViewsToServer();
      renderViewPane();
    });

    const delBtn = document.createElement("button");
    delBtn.className = "view-delete-btn";
    delBtn.textContent = "\u00d7";
    delBtn.title = "Delete view";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.currentViews = state.currentViews.filter((v) => v.id !== view.id);
      if (state.activeViewId === view.id) {
        state.activeViewId = null;
        saveActiveViewToServer();
      }
      saveViewsToServer();
      renderViewPane();
    });

    li.append(marker, name, saveBtn, delBtn);

    // Click to apply (delayed to allow double-click)
    let viewClickTimer = null;
    li.addEventListener("click", () => {
      if (state._viewDragged) return;  // a reorder drag just ended; don't apply
      if (viewClickTimer) clearTimeout(viewClickTimer);
      viewClickTimer = setTimeout(() => {
        viewClickTimer = null;
        if (state.activeViewId === view.id) {
          // Toggle off: clear filters and deactivate view
          state.activeViewId = null;
          textFilters.length = 0;
          tagFilters.length = 0;
          state.currentSort = null;
          state._stashedSort = null;
          state.showActive = true;
          state.showDone = true;
          state.dateFilterActive = false;
          document.getElementById("btn-date-filter").classList.remove("active");
          hiddenTagIds.clear();
          searchInput.value = "";
          syncCompletionUI();
          renderFilterBar();
          renderItems();
          renderTagPane();
        } else {
          state.activeViewId = view.id;
          applyViewState(view);
        }
        saveActiveViewToServer();
        renderViewPane();
      }, 250);
    });

    // Double-click to rename
    name.addEventListener("dblclick", (e) => {
      if (viewClickTimer) { clearTimeout(viewClickTimer); viewClickTimer = null; }
      e.stopPropagation();
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "list-rename-input";
      inp.value = view.name;
      name.replaceWith(inp);
      inp.focus();
      inp.select();
      function commit() {
        const val = inp.value.trim();
        if (val && val !== view.name) {
          view.name = val;
          saveViewsToServer();
        }
        renderViewPane();
      }
      inp.addEventListener("blur", commit);
      inp.addEventListener("keydown", (ke) => {
        if (ke.key === "Enter") { ke.preventDefault(); inp.blur(); }
        if (ke.key === "Escape") { inp.value = view.name; inp.blur(); }
        ke.stopPropagation();
      });
      inp.addEventListener("click", (ce) => ce.stopPropagation());
      inp.addEventListener("mousedown", (me) => me.stopPropagation());
    });

    viewListEl.appendChild(li);
  }
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  btnSaveView.addEventListener("click", () => {
    // Create new view with inline naming
    const li = document.createElement("li");
    li.className = "view-entry";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "list-rename-input";
    inp.placeholder = "View name\u2026";
    li.appendChild(inp);
    viewListEl.insertBefore(li, viewListEl.firstChild);
    inp.focus();
    let committed = false;
    function commit() {
      if (committed) return;
      committed = true;
      const name = inp.value.trim();
      if (name) {
        const view = {
          id: Math.random().toString(36).slice(2, 14),
          name,
          ...captureViewState(),
        };
        state.currentViews.push(view);
        state.activeViewId = view.id;
        saveViewsToServer();
        saveActiveViewToServer();
      }
      renderViewPane();
    }
    inp.addEventListener("blur", commit);
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
      if (e.key === "Escape") { inp.value = ""; inp.blur(); }
      e.stopPropagation();
    });
  });
}
