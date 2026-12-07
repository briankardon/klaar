import { state } from "./state.js";
import {
  api, emptyState, hidePaneDivider, listIndex, listView, mobileQuery, tagPane,
} from "./core.js";
import { deleteListById, loadLists, startListRename } from "./lists.js";
import { hideContextMenu } from "./context-menu.js";
import { panelBackdrop } from "./shell.js";

// -------------------------------------------------------------------
// List context menu
// -------------------------------------------------------------------

const listCtxMenu = document.getElementById("list-context-menu");
const listCtxHeader = document.getElementById("list-ctx-header");
let listCtxId = null;
let listCtxName = null;

export function showListContextMenu(e, listId, listName, ownerId) {
  e.preventDefault();
  listCtxId = listId;
  listCtxName = listName;
  listCtxHeader.textContent = listName;
  hideContextMenu();

  const isOwner = !ownerId || ownerId === state.currentUserId;
  document.getElementById("list-ctx-rename").style.display = isOwner ? "" : "none";
  document.getElementById("list-ctx-delete").style.display = isOwner ? "" : "none";
  document.getElementById("list-ctx-api-access").style.display = isOwner ? "" : "none";
  document.getElementById("list-ctx-leave").style.display = isOwner ? "none" : "";

  if (mobileQuery.matches) {
    listCtxMenu.style.left = "0";
    listCtxMenu.style.top = "";
    listCtxMenu.style.bottom = "0";
    listCtxMenu.style.right = "0";
    listCtxMenu.style.borderRadius = "12px 12px 0 0";
    listCtxMenu.style.width = "100%";
    panelBackdrop.style.pointerEvents = "none";
    panelBackdrop.classList.add("active");
  } else {
    listCtxMenu.style.bottom = "";
    listCtxMenu.style.right = "";
    listCtxMenu.style.borderRadius = "";
    listCtxMenu.style.width = "";
    listCtxMenu.style.left = e.clientX + "px";
    listCtxMenu.style.top = e.clientY + "px";
  }
  listCtxMenu.classList.remove("hidden");
}

export function hideListContextMenu() {
  listCtxMenu.classList.add("hidden");
  if (mobileQuery.matches) {
    panelBackdrop.classList.remove("active");
    panelBackdrop.style.pointerEvents = "";
  }
}

export async function leaveList(listId, listName) {
  if (!confirm(`Leave "${listName}"? You will lose access unless re-shared.`)) return;
  await api(`/lists/${listId}/leave`, { method: "POST" });
  if (listId === state.currentListId) {
    state.currentListId = null;
    listView.classList.add("hidden");
    tagPane.classList.add("hidden");
    hidePaneDivider();
    emptyState.classList.remove("hidden");
  }
  await loadLists();
}

// -------------------------------------------------------------------
// API access modal — list-scoped API token management
// -------------------------------------------------------------------

const apiAccessModal = document.getElementById("api-access-modal");
let apiAccessListId = null;
let apiAccessListName = null;

function apiEndpointFor(listId) {
  return window.location.origin + "/api/lists/" + listId;
}

function setApiAccessMsg(text, isError) {
  const el = document.getElementById("api-access-msg");
  el.textContent = text || "";
  el.style.color = isError ? "var(--accent-red, #c0392b)" : "var(--text-secondary)";
}

function renderApiAccessState(info) {
  const emptyEl = document.getElementById("api-access-empty");
  const activeEl = document.getElementById("api-access-active");
  const regenBtn = document.getElementById("api-access-regenerate");
  const revokeBtn = document.getElementById("api-access-revoke");
  if (info && info.token) {
    emptyEl.classList.add("hidden");
    activeEl.classList.remove("hidden");
    regenBtn.classList.remove("hidden");
    revokeBtn.classList.remove("hidden");
    document.getElementById("api-access-url").value = apiEndpointFor(info.list_id);
    const tokenInput = document.getElementById("api-access-token");
    tokenInput.value = info.token;
    tokenInput.type = "password";
    document.getElementById("api-access-show").textContent = "Show";
    document.getElementById("api-access-created").textContent =
      info.created_at ? new Date(info.created_at).toLocaleString() : "—";
    document.getElementById("api-access-last-used").textContent =
      info.last_used_at ? new Date(info.last_used_at).toLocaleString() : "never";
  } else {
    emptyEl.classList.remove("hidden");
    activeEl.classList.add("hidden");
    regenBtn.classList.add("hidden");
    revokeBtn.classList.add("hidden");
  }
}

async function showApiAccessModal(listId, listName) {
  apiAccessListId = listId;
  apiAccessListName = listName;
  document.getElementById("api-access-title").textContent = "API access: " + listName;
  setApiAccessMsg("");
  renderApiAccessState(null);
  apiAccessModal.classList.remove("hidden");
  const info = await api(`/lists/${listId}/api-token`);
  if (!info || info.error) {
    setApiAccessMsg(info?.error || "Failed to load token info.", true);
    return;
  }
  renderApiAccessState(info);
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    return false;
  }
}

// -------------------------------------------------------------------
// Sharing modal
// -------------------------------------------------------------------

const sharingModal = document.getElementById("sharing-modal");

async function showSharingModal(listId) {
  const [sharing, contacts] = await Promise.all([
    api(`/lists/${listId}/sharing`),
    api("/contacts"),
  ]);
  if (!sharing || sharing.error) return;

  document.getElementById("sharing-modal-title").textContent = "Sharing";
  const ownerEl = document.getElementById("sharing-owner");
  if (sharing.owner) {
    ownerEl.textContent = `Owner: ${sharing.owner.display_name} (${sharing.owner.username})`;
  } else {
    ownerEl.textContent = "Owner: unset";
  }

  const listEl = document.getElementById("sharing-list");
  const noContactsEl = document.getElementById("sharing-no-contacts");
  listEl.innerHTML = "";

  const contactList = contacts?.contacts || [];
  const sharedMap = {};
  for (const s of sharing.shared_with) {
    sharedMap[s.user_id] = s.permission;
  }

  if (!sharing.is_owner) {
    // Non-owners can only view sharing info
    if (sharing.shared_with.length === 0) {
      noContactsEl.textContent = "This list is not shared with anyone.";
    } else {
      noContactsEl.textContent = "";
      for (const s of sharing.shared_with) {
        const row = document.createElement("div");
        row.className = "sharing-row";
        // textContent, not innerHTML: names and permission are user-supplied.
        const nameEl = document.createElement("span");
        nameEl.className = "sharing-name";
        nameEl.textContent = `${s.display_name} (${s.username})`;
        const permEl = document.createElement("span");
        permEl.style.cssText = "font-size:0.75rem; color:var(--text-muted)";
        permEl.textContent = s.permission;
        row.append(nameEl, permEl);
        listEl.appendChild(row);
      }
    }
  } else if (contactList.length === 0) {
    noContactsEl.textContent = "Add contacts on the User page to share lists.";
  } else {
    noContactsEl.textContent = "";
    for (const c of contactList) {
      const perm = sharedMap[c.id] || null;
      const row = document.createElement("div");
      row.className = "sharing-row";

      const name = document.createElement("span");
      name.className = "sharing-name";
      name.textContent = `${c.display_name} (${c.username})`;

      const controls = document.createElement("span");
      controls.className = "sharing-controls";

      const levels = [
        { key: null, label: "None" },
        { key: "view", label: "View" },
        { key: "check", label: "Check" },
        { key: "edit", label: "Edit" },
      ];

      async function setPermission(newPerm) {
        const current = await api(`/lists/${listId}`);
        if (!current || current.error) return;
        let sw = current.shared_with || [];
        sw = sw.filter(s => s.user_id !== c.id);
        if (newPerm) {
          sw.push({ user_id: c.id, permission: newPerm });
        }
        await api(`/lists/${listId}`, { method: "PATCH", body: { shared_with: sw } });
        showSharingModal(listId);
      }

      for (const lvl of levels) {
        const btn = document.createElement("button");
        btn.className = "sharing-btn" + (perm === lvl.key ? " active" : "");
        btn.textContent = lvl.label;
        btn.addEventListener("click", () => setPermission(perm === lvl.key ? null : lvl.key));
        controls.appendChild(btn);
      }
      row.append(name, controls);
      listEl.appendChild(row);
    }
  }

  sharingModal.classList.remove("hidden");
}

// Startup wiring. Called once from main.js after every module has loaded, in
// the order main.js lists the modules. Top-level code in this file only
// declares things; anything that has to *run* at startup belongs in here.
export function init() {
  document.getElementById("list-ctx-rename").addEventListener("click", () => {
    hideListContextMenu();
    const li = listIndex.querySelector(`li[data-id="${listCtxId}"]`);
    if (li) startListRename(li, listCtxId, listCtxName);
  });

  document.getElementById("list-ctx-delete").addEventListener("click", () => {
    hideListContextMenu();
    deleteListById(listCtxId, listCtxName);
  });

  document.getElementById("list-ctx-leave").addEventListener("click", () => {
    hideListContextMenu();
    leaveList(listCtxId, listCtxName);
  });

  document.getElementById("list-ctx-sharing").addEventListener("click", () => {
    hideListContextMenu();
    showSharingModal(listCtxId);
  });

  document.getElementById("list-ctx-copy-cal").addEventListener("click", async (e) => {
    const el = e.currentTarget;
    const originalText = "Copy calendar URL";
    const flash = (msg) => {
      el.textContent = msg;
      setTimeout(() => { el.textContent = originalText; hideListContextMenu(); }, 900);
    };
    const tokenRes = await api("/me/calendar-token");
    if (!tokenRes || tokenRes.error) { flash("Failed"); return; }
    const url = window.location.origin + "/calendar/" + tokenRes.token + "/" + listCtxId + ".ics";
    try {
      await navigator.clipboard.writeText(url);
      flash("Copied!");
    } catch (err) {
      flash("Copy failed");
    }
  });

  document.getElementById("list-ctx-api-access").addEventListener("click", () => {
    hideListContextMenu();
    showApiAccessModal(listCtxId, listCtxName);
  });

  document.getElementById("api-access-close").addEventListener("click", () => {
    apiAccessModal.classList.add("hidden");
  });
  apiAccessModal.addEventListener("click", (e) => {
    if (e.target === apiAccessModal) apiAccessModal.classList.add("hidden");
  });

  document.getElementById("api-access-generate").addEventListener("click", async () => {
    setApiAccessMsg("Generating…");
    const info = await api(`/lists/${apiAccessListId}/api-token`, { method: "POST" });
    if (!info || info.error) {
      setApiAccessMsg(info?.error || "Failed to generate.", true);
      return;
    }
    renderApiAccessState(info);
    setApiAccessMsg("Token generated. Copy it now — Show reveals it any time.");
  });

  document.getElementById("api-access-regenerate").addEventListener("click", async () => {
    if (!confirm("Regenerate this list's API token? Any tool currently using the old token will stop working until updated.")) return;
    setApiAccessMsg("Regenerating…");
    const info = await api(`/lists/${apiAccessListId}/api-token`, { method: "POST" });
    if (!info || info.error) {
      setApiAccessMsg(info?.error || "Failed to regenerate.", true);
      return;
    }
    renderApiAccessState(info);
    setApiAccessMsg("New token issued. Old token is no longer valid.");
  });

  document.getElementById("api-access-revoke").addEventListener("click", async () => {
    if (!confirm("Revoke this list's API token? Anything using it will lose access immediately.")) return;
    setApiAccessMsg("Revoking…");
    const res = await api(`/lists/${apiAccessListId}/api-token`, { method: "DELETE" });
    if (res && res.error) {
      setApiAccessMsg(res.error, true);
      return;
    }
    renderApiAccessState(null);
    setApiAccessMsg("Token revoked.");
  });

  document.getElementById("api-access-show").addEventListener("click", () => {
    const tokenInput = document.getElementById("api-access-token");
    const btn = document.getElementById("api-access-show");
    if (tokenInput.type === "password") {
      tokenInput.type = "text";
      btn.textContent = "Hide";
    } else {
      tokenInput.type = "password";
      btn.textContent = "Show";
    }
  });

  document.getElementById("api-access-copy-url").addEventListener("click", async () => {
    const ok = await copyToClipboard(document.getElementById("api-access-url").value);
    setApiAccessMsg(ok ? "URL copied." : "Copy failed.", !ok);
  });

  document.getElementById("api-access-copy-token").addEventListener("click", async () => {
    const ok = await copyToClipboard(document.getElementById("api-access-token").value);
    setApiAccessMsg(ok ? "Token copied." : "Copy failed.", !ok);
  });

  document.getElementById("api-access-copy-share").addEventListener("click", async () => {
    const url = document.getElementById("api-access-url").value;
    const token = document.getElementById("api-access-token").value;
    const docs = window.location.origin + "/api/docs";
    const msg =
      `I'm granting you write access to one of my Klaar lists.\n\n` +
      `API endpoint: ${url}\n` +
      `Token: ${token}\n` +
      `Auth: send "Authorization: Bearer <token>" on every request.\n` +
      `API reference: ${docs}\n\n` +
      `Please fetch the API reference first to learn the endpoints, then proceed.`;
    const ok = await copyToClipboard(msg);
    setApiAccessMsg(ok ? "Share message copied." : "Copy failed.", !ok);
  });

  // Close list context menu on outside click
  document.addEventListener("click", (e) => {
    if (!listCtxMenu.contains(e.target)) hideListContextMenu();
  });

  document.getElementById("sharing-close").addEventListener("click", () => {
    sharingModal.classList.add("hidden");
  });
  sharingModal.addEventListener("click", (e) => {
    if (e.target === sharingModal) sharingModal.classList.add("hidden");
  });
}
