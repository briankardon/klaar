// Entry point (the only script index.html loads).
//
// Modules import each other freely, including in cycles, so the order in
// which the browser evaluates them is not something to rely on. That is why
// a module's top level only declares things, and whatever has to run at
// startup lives in its init(). The loop below runs those in a fixed order.
import * as sharedState from "./state.js";
import * as core from "./core.js";
import * as lists from "./lists.js";
import * as selection from "./selection.js";
import * as items from "./items.js";
import * as mutations from "./mutations.js";
import * as filters from "./filters.js";
import * as tags from "./tags.js";
import * as views from "./views.js";
import * as contextMenu from "./context-menu.js";
import * as keyboard from "./keyboard.js";
import * as listMenu from "./list-menu.js";
import * as undo from "./undo.js";
import * as drag from "./drag.js";
import * as mobile from "./mobile.js";
import * as shell from "./shell.js";
import * as upcoming from "./upcoming.js";
import * as init from "./init.js";

// Startup order. It matters where two modules listen for the same event on
// the same target (document clicks, key presses): listeners fire in the
// order they were added.
const modules = {
  core, lists, selection, items, mutations, filters, tags, views, contextMenu,
  keyboard, listMenu, undo, drag, mobile, shell, upcoming, init,
};
for (const mod of Object.values(modules)) mod.init?.();

// For poking around in the browser console only, e.g. klaar.state.currentItems,
// klaar.selectedIds or klaar.items.renderItems() (exported names only).
// Application code must use imports, not this.
window.klaar = { ...sharedState, ...modules };
