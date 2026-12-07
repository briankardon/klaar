import { loadLists } from "./lists.js";
import { loadCurrentUser } from "./shell.js";
import { openItemDeepLink } from "./upcoming.js";

// -------------------------------------------------------------------
// Init
// -------------------------------------------------------------------

const _h1 = document.querySelector("header h1");

// Deep link: URLs like /#list=<list_id>&item=<item_id> (emitted in ICS feeds)
// open the referenced item after login completes. Also fired on hashchange
// so clicking another calendar event while Klaar is already open just works.
const _DEEP_LINK_ID = /^[a-f0-9]{1,24}$/;
function parseDeepLinkHash() {
  const h = location.hash.replace(/^#/, "");
  if (!h) return null;
  const params = new URLSearchParams(h);
  const listId = params.get("list");
  const itemId = params.get("item");
  if (!listId || !_DEEP_LINK_ID.test(listId)) return null;
  if (itemId && !_DEEP_LINK_ID.test(itemId)) return null;
  return { listId, itemId: itemId || null };
}
async function maybeHandleDeepLink() {
  const dl = parseDeepLinkHash();
  if (!dl) return;
  await openItemDeepLink(dl.listId, dl.itemId);
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  _h1.textContent = "Klaar";

  window.addEventListener("hashchange", maybeHandleDeepLink);

  loadCurrentUser().then(() => loadLists()).then(maybeHandleDeepLink);
}
