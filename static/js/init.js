// -------------------------------------------------------------------
// Init
// -------------------------------------------------------------------

const _h1 = document.querySelector("header h1");
_h1.textContent = "Klaar";
// Debug panel toggle: long-press on mobile, double-click on desktop
if (_isMobile && _dbgEl) {
  let _dbgTimer = null;
  _h1.addEventListener("touchstart", () => {
    _dbgTimer = setTimeout(() => {
      _dbgEl.style.display = _dbgEl.style.display === "none" ? "block" : "none";
      _dbgTimer = null;
    }, 500);
  }, { passive: true });
  _h1.addEventListener("touchend", () => { if (_dbgTimer) { clearTimeout(_dbgTimer); _dbgTimer = null; } });
  _h1.addEventListener("touchmove", () => { if (_dbgTimer) { clearTimeout(_dbgTimer); _dbgTimer = null; } });
}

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
window.addEventListener("hashchange", maybeHandleDeepLink);

loadCurrentUser().then(() => loadLists()).then(maybeHandleDeepLink);
