# Klaar

A collaborative, hierarchical to-do list app — Flask backend, vanilla-JS frontend.

## Running

```
pip install -r requirements.txt
python server.py --gen-key      # first time only (see Encryption below)
python server.py                # dev server on :5000
```

In production it's served with gunicorn (e.g. on NearlyFreeSpeech). The key
must already exist before gunicorn starts — see below.

Run **one** gunicorn worker process (`--workers 1`, as `run-klaar.sh` does).
Undo history lives in the worker's memory and list files are updated without
cross-process locking, so multiple workers would split undo history and could
lose concurrent edits. Requests within the one process are serialised.

## Frontend layout

The main page's script is a set of ES modules in `static/js/`. `index.html`
loads one of them, `main.js`, which imports the rest.

- **Imports and exports.** A name is visible outside its file only if it is
  `export`ed, and a file can only use another file's names by `import`ing
  them. Anything not exported is private to its module.
- **Shared state.** Mutable data that more than one module touches lives in
  `state.js`: variables that get reassigned are properties of the `state`
  object (`state.currentItems = ...`), because an imported binding cannot be
  reassigned from outside its module. A variable only one module uses stays in
  that module.
- **Startup.** The modules import each other in cycles, so the order the
  browser evaluates them in is not dependable. A module's top level therefore
  only *declares* things (functions, constants, DOM lookups); anything that
  must *run* at startup — mostly `addEventListener` wiring — goes in the
  module's exported `init()`. `main.js` calls every `init()` in a fixed order.
- **Console debugging.** `main.js` puts the modules on `window.klaar`, e.g.
  `klaar.state.currentItems` or `klaar.items.renderItems()`. That is for the
  browser console only; application code uses imports.

| File | Contents |
| --- | --- |
| `main.js` | Entry point: imports every module, runs their `init()`s in order |
| `state.js` | Shared mutable state |
| `core.js` | Version, DOM refs, pane divider, text-width ruler, `api()`, caret and item-tag helpers |
| `lists.js` | Sidebar list index, list selection/rename/delete, import and export |
| `selection.js` | Collapse/expand and item selection |
| `items.js` | Visible-row computation and the virtualised item renderer |
| `mutations.js` | Optimistic item edits and syncing with the server |
| `filters.js` | Search, filters, sorting, completion toggles |
| `tags.js` | Tag pane and applying tags to items |
| `views.js` | Saved views |
| `context-menu.js` | Item context menu and its actions |
| `keyboard.js` | Global keyboard shortcuts |
| `list-menu.js` | List context menu, API-access and sharing modals |
| `undo.js` | Undo / redo |
| `drag.js` | Desktop drag and drop |
| `mobile.js` | Touch handling, reorder mode, per-item popover, add mode |
| `shell.js` | Logout, mobile panel toggles, background polling |
| `upcoming.js` | Cross-list "Upcoming" modal |
| `init.js` | Deep links and the first data load |

`static/debug-console.js` (the on-screen log for phones) is deliberately *not*
a module: it is a plain script loaded before `main.js`, so that it can still
report the error when a module fails to load or throws during startup.

The version number is `KLAAR_VERSION` near the top of `core.js`.

## Tests

```
pip install -r requirements-dev.txt
python -m pytest tests
```

The suite drives the HTTP API through Flask's test client. Each test gets its
own temporary data directory, so it never reads or writes `./data`.

## Encryption at rest

List files and `users.json` are stored **encrypted** on disk, so the raw
`data/*.json` files are opaque ciphertext. This protects against casual
browsing of users' data by anyone with filesystem access (including the
operator). It is *not* a zero-knowledge / E2EE scheme — the running server
holds the key and can read everything; it's a "files aren't plaintext" layer.

### The master key

- Lives in a single key file, **outside** the `data/` directory so it is never
  swept into backups. Default location: `./.klaar_enc_key` (a sibling of
  `data/`). Override with the `KLAAR_ENC_KEY_FILE` environment variable.
- It is **never generated automatically on startup.** It's created by an
  explicit action (the admin UI button, or the CLI below).
- **If the key is lost, all encrypted lists and user accounts are permanently
  unrecoverable.** Back it up somewhere safe (e.g. a password manager),
  separately from your data backups.

> **Where to put the key:** point `KLAAR_ENC_KEY_FILE` at a location that is
> (a) writable/readable by the user the web server runs as, and (b) not in
> backups / not web-served. On NearlyFreeSpeech the daemon runs as the `web`
> user, so the key must be web-writable. The `data/` directory works well: the
> daemon already writes there, a dotfile like `data/.klaar_enc_key` is excluded
> from backups (those archive only `*.json`), and it isn't web-served (same dir
> as `.secret_key`). **Do not** use `/home/private` — that's the member's own
> `0700` home directory and the `web` user can't access it, which will crash
> the daemon at startup.

### Enabling encryption (recommended: in-app)

The web server runs as its own user (e.g. `web` on NFSN) and owns the data
files. The simplest, ownership-safe way to enable encryption is from inside
that process:

1. Make sure no stale key file exists that the web user can't read (if you
   created one as a different SSH user, remove it).
2. Start the server. With no key and no encrypted data yet, it boots in
   **plaintext bootstrap mode** and logs a warning.
3. As an admin, open the user page → **Encryption at Rest** → **Encrypt
   existing data**. This generates the key as the server's own user and
   encrypts all plaintext files in place.
4. **Copy the key shown and back it up** (password manager). The key file is
   owned by the web user, so you generally can't read it over SSH — the UI
   surfaces it for exactly this reason.

This is idempotent — re-running skips already-encrypted files and never
regenerates an existing key.

### Enabling encryption (CLI alternative)

If you can run commands *as the web user* (so file ownership matches), from the
app directory:

```
python server.py --gen-key           # create the key (won't overwrite)
python server.py --encrypt-existing  # encrypt existing plaintext data
```

### Normal startup behavior

On startup (dev server or gunicorn import) the server:

1. **Boots in plaintext bootstrap mode** if there's no key *and* no encrypted
   data yet — so you can reach the admin action to enable encryption. It does
   not silently mint a key.
2. **Refuses to boot if encrypted data exists but the key is missing** — rather
   than stranding it behind a fresh key.
3. **Refuses to boot if the key can't decrypt existing data** — catches the
   "wrong key restored" case before serving anything.

So if a restart ever fails with a key error, **stop and restore the correct
key** rather than letting anything regenerate.

### Restoring from a backup

Data backups (in `data/backups/`) contain only ciphertext — the key is not in
them by design. To restore, you need both the backup **and** the matching key
file. Keep them in separate safe places.

## Backups

The server writes a daily snapshot of all data files to `data/backups/` (most
recent 7 kept). Admins can browse/restore individual lists from the user page,
or download a raw archive. See the in-app Help page for details.

## Accounts & invites

Registration requires an email address and an invite link (generated by an
admin from the user page) unless global open registration is enabled by placing
a `data/.registration_open` marker file. Per-invite markers live at
`data/.registration_open_<token>` and are single-use. Admins can manage invite
links and user accounts (including emails) from the user page.
