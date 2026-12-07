// -------------------------------------------------------------------
// Shared state
//
// Everything mutable that more than one module reads or writes. An imported
// binding can't be reassigned from another module, so shared variables that
// get replaced wholesale (`state.currentItems = data.items`) live on this one
// object; shared collections that are only ever mutated in place are plain
// exports below it. A variable used by a single module belongs in that
// module, not here.
//
// This module imports nothing, so it is always evaluated first.
// -------------------------------------------------------------------

export const state = {
  // --- The open list ---
  currentListId: null,
  currentItems: [],          // latest items from server
  currentTags: [],           // tag definitions for current list
  currentViews: [],          // [{id, name, ...state}]
  activeViewId: null,        // currently applied view
  knownVersion: null,        // version counter from server
  currentUserId: null,

  // --- Selection ---
  lastSelectedId: null,      // anchor for shift-click range selection

  // --- Filters and sorting ---
  currentSort: null,         // {tagId, direction} | {type:"date"|"done", direction} | null
  _stashedSort: null,        // sort saved when date filter is toggled on; restored on toggle off
  // Completion filter is two independent toggles. An item passes if it's active
  // and showActive, or done and showDone. The UI never lets both go false (it
  // flips the other on), so "nothing shows" is unreachable through clicks.
  showActive: true,
  showDone: true,
  dateFilterActive: false,   // when true, only items with any date-valued tag match

  // --- Rendering ---
  ITEM_HEIGHT: null,         // row height in px; set by items.js at load, and again when the layout flips mobile/desktop
  visibleList: [],           // computed list of visible items [{item, dataIdx, isParent, isCollapsed, isFilterAncestor}]
  _suppressScrollRender: false,  // true while code scrolls the list itself and re-renders by hand

  // --- Interaction in progress ---
  ctxItemId: null,           // item the context menu is open for
  dragState: null,           // desktop item drag
  _viewDragged: false,       // a view was just drag-reordered; swallow the click that follows
  reorderItemId: null,       // mobile reorder mode: the item being moved
  reorderBlockIds: null,     // ...and the Set of ids moving with it (item + children if hierarchy)
  addModeItemId: null,       // mobile add mode: the item to add above/below
  _suppressNextClick: false, // a swipe just completed; ignore the click the browser synthesises
  _autoEditId: null,         // item ID to auto-open mobile editor on next render
  _keyboardHolder: null,     // temp offscreen input to keep iOS keyboard alive across await

  // --- Background sync ---
  lastActivity: Date.now(),  // last user interaction or remote change; drives the polling back-off
};

export const collapsedIds = new Set();  // client-side collapse state
export const selectedIds = new Set();   // client-side selection state
export const hiddenTagIds = new Set();  // client-side tag visibility state
export const textFilters = [];          // [{pattern: string, regex: RegExp}]
export const tagFilters = [];           // [{tagId, condition}] — multiple per tag allowed
