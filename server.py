"""Klaar - a collaborative todo list server."""

import base64
import copy
import hashlib
import hmac
import json
import os
import re
import secrets
import struct
import sys
import tarfile
import tempfile
import threading
import time
import uuid
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path

from flask import Flask, abort, g, jsonify, request, send_from_directory, session
from flask.sessions import SecureCookieSessionInterface
from werkzeug.security import generate_password_hash, check_password_hash

app = Flask(__name__, static_folder="static")

DATA_DIR = Path("data")
DATA_DIR.mkdir(exist_ok=True)
USERS_FILE = DATA_DIR / "users.json"
BACKUP_DIR = DATA_DIR / "backups"
BACKUP_RETENTION_COUNT = 7

# Generate or load a persistent secret key
_secret_path = DATA_DIR / ".secret_key"
if _secret_path.exists():
    app.secret_key = _secret_path.read_bytes()
else:
    app.secret_key = secrets.token_bytes(32)
    _secret_path.write_bytes(app.secret_key)

app.permanent_session_lifetime = timedelta(days=90)
# Explicit SameSite: endpoints parse JSON regardless of Content-Type, so a
# cross-site <form enctype="text/plain"> POST would otherwise be a working
# CSRF vector in any browser that still sends unlabelled cookies cross-site.
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"


class _KlaarSessionInterface(SecureCookieSessionInterface):
    """Mark the session cookie Secure whenever the request arrived over HTTPS
    (directly, or via a TLS-terminating proxy that sets X-Forwarded-Proto).
    Decided per request rather than by config so plain-http local development
    keeps working without a switch to remember."""

    def get_cookie_secure(self, app):
        if request.is_secure:
            return True
        proto = request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower()
        return proto == "https"


app.session_interface = _KlaarSessionInterface()

# Largest legitimate request is a pasted-text import; this is far above it.
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024


# ---------------------------------------------------------------------------
# Request validation
#
# Handlers pull every client-supplied value through one of these helpers, so
# a wrong type is a 400 with a JSON error rather than an unhandled exception
# (500) part-way through a mutation — or worse, junk persisted into a list
# file where it breaks later readers.
# ---------------------------------------------------------------------------

def _bad(message: str):
    abort(400, description=message)


@app.errorhandler(400)
def _bad_request(e):
    return jsonify({"error": e.description or "bad request"}), 400


@app.errorhandler(413)
def _too_large(e):
    return jsonify({"error": "request too large"}), 413


def _body() -> dict:
    """The request body as a JSON object. Content-Type is not required to be
    application/json (API-token clients often omit it); CSRF is handled by
    the SameSite session cookie instead."""
    data = request.get_json(force=True, silent=True)
    if not isinstance(data, dict):
        _bad("request body must be a JSON object")
    return data


def _str(body: dict, key: str, default: str = "", max_len: int | None = None) -> str:
    v = body.get(key, default)
    if not isinstance(v, str):
        _bad(f"{key} must be a string")
    return v if max_len is None else v[:max_len]


def _int(body: dict, key: str, default: int = 0) -> int:
    v = body.get(key, default)
    if isinstance(v, bool) or not isinstance(v, int):
        _bad(f"{key} must be an integer")
    return v


def _id_list(body: dict, key: str) -> list[str]:
    v = body.get(key, [])
    if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
        _bad(f"{key} must be a list of ids")
    return v


def _dict_list(body: dict, key: str) -> list[dict]:
    v = body.get(key, [])
    if not isinstance(v, list) or not all(isinstance(x, dict) for x in v):
        _bad(f"{key} must be a list of objects")
    return v


_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,8}$")
MAX_TEXT_LENGTH = 1000
MAX_VIEWS_BYTES = 256 * 1024


def _clean_color(v) -> str:
    if not isinstance(v, str) or not _COLOR_RE.match(v):
        _bad("color must be a hex colour like #3498db")
    return v


def _clean_item_tags(raw) -> list[dict]:
    """Normalise an item's tag references to [{id, value}]. Checks shape, not
    membership: a reference to a tag the list doesn't define is harmless (the
    UI skips it) and can legitimately occur mid-undo or mid-move."""
    if not isinstance(raw, list):
        _bad("tags must be a list")
    out = []
    for t in raw:
        if isinstance(t, str):
            t = {"id": t}
        if not isinstance(t, dict) or not isinstance(t.get("id"), str) or not 0 < len(t["id"]) <= 64:
            _bad("each tag must be an object with an id")
        value = t.get("value")
        if isinstance(value, bool) or not (value is None or isinstance(value, (str, int, float))):
            _bad("tag value must be text, a number or null")
        if isinstance(value, str):
            value = value[:MAX_TEXT_LENGTH]
        out.append({"id": t["id"], "value": value})
    return out


def _clean_views(raw) -> list[dict]:
    """Saved views are opaque UI state owned by the frontend; enforce only
    what the server and other clients rely on: a list of objects with a
    string id and name, bounded in size."""
    if not isinstance(raw, list) or not all(isinstance(v, dict) for v in raw):
        _bad("views must be a list of objects")
    for v in raw:
        if not isinstance(v.get("id"), str) or not isinstance(v.get("name", ""), str):
            _bad("each view needs a string id and name")
    if len(json.dumps(raw)) > MAX_VIEWS_BYTES:
        _bad("views too large")
    return raw

# ---------------------------------------------------------------------------
# At-rest encryption of list / user data files
#
# Goal: the raw .json files on disk are opaque ciphertext, so the operator
# can't casually browse and read users' lists. The master key lives OUTSIDE
# the data dir (so it isn't swept into backups) — default ./.klaar_enc_key,
# overridable via KLAAR_ENC_KEY_FILE. A leaked backup archive therefore
# contains only ciphertext with no key inside it.
#
# The key is NEVER generated automatically. It is created once, explicitly,
# via `python server.py --gen-key`, and existing plaintext data is encrypted
# explicitly via `python server.py --encrypt-existing` (see README). On normal
# startup, a missing key is a fatal error: the server refuses to boot rather
# than silently minting a fresh key that couldn't decrypt existing data.
#
# Construction: HMAC-SHA256 used as a PRF in CTR mode for the keystream,
# plus encrypt-then-MAC with a separate HMAC key (standard, well-understood
# compositions of a vetted primitive). This avoids a third-party crypto
# dependency, which matters because NFSN runs FreeBSD where the usual
# `cryptography` wheel isn't available and a source build needs a Rust
# toolchain. It is NOT a substitute for a real AEAD against a sophisticated
# attacker, but it comfortably meets the "operator can't casually read the
# files" threat model this was built for.
# ---------------------------------------------------------------------------

ENC_MAGIC = b"KLAARENC1\n"  # prefix marking an encrypted blob; also a version tag
_ENC_KEY_PATH = Path(os.environ.get("KLAAR_ENC_KEY_FILE", str(DATA_DIR.parent / ".klaar_enc_key")))
_enc_key_cache: bytes | None = None


def _key_present() -> bool:
    """Whether the key file exists and is accessible. os.path.exists swallows
    permission errors (returns False), so a key path the server's user can't
    reach degrades to 'no key' rather than raising at the call site."""
    return os.path.exists(_ENC_KEY_PATH)


def _enc_master_key() -> bytes:
    global _enc_key_cache
    if _enc_key_cache is not None:
        return _enc_key_cache
    if not _key_present():
        raise RuntimeError(
            f"Encryption key not found at {_ENC_KEY_PATH}. "
            f"Generate one with `python server.py --gen-key` (or point "
            f"KLAAR_ENC_KEY_FILE at an existing key). The key is never created "
            f"automatically."
        )
    _enc_key_cache = _ENC_KEY_PATH.read_bytes()
    return _enc_key_cache


def _xor_bytes(a: bytes, b: bytes) -> bytes:
    # Big-int XOR — far faster than a Python byte-by-byte loop on large lists.
    return (int.from_bytes(a, "big") ^ int.from_bytes(b, "big")).to_bytes(len(a), "big")


def _enc_keystream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
    """HMAC-SHA256(enc_key, nonce || counter) for counter = 0, 1, 2, ...
    The keyed HMAC state is built once and copied per block, which produces
    identical bytes to a fresh hmac.new() per block at roughly a third of
    the cost (this loop dominates the time to load or save a list)."""
    keyed = hmac.new(enc_key, nonce, hashlib.sha256)
    pack = struct.Struct(">Q").pack
    blocks = []
    for counter in range((length + 31) // 32):
        h = keyed.copy()
        h.update(pack(counter))
        blocks.append(h.digest())
    return b"".join(blocks)[:length]


def _encrypt_bytes(plaintext: bytes) -> bytes:
    key = _enc_master_key()
    nonce = os.urandom(16)
    enc_key = hmac.new(key, nonce + b"enc", hashlib.sha256).digest()
    mac_key = hmac.new(key, nonce + b"mac", hashlib.sha256).digest()
    ciphertext = _xor_bytes(plaintext, _enc_keystream(enc_key, nonce, len(plaintext)))
    tag = hmac.new(mac_key, nonce + ciphertext, hashlib.sha256).digest()
    return ENC_MAGIC + nonce + tag + ciphertext


def _decrypt_bytes(blob: bytes) -> bytes:
    body = blob[len(ENC_MAGIC):]
    nonce, tag, ciphertext = body[:16], body[16:48], body[48:]
    key = _enc_master_key()
    mac_key = hmac.new(key, nonce + b"mac", hashlib.sha256).digest()
    expected = hmac.new(mac_key, nonce + ciphertext, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, tag):
        raise ValueError("ciphertext authentication failed (wrong key or corrupt file)")
    enc_key = hmac.new(key, nonce + b"enc", hashlib.sha256).digest()
    return _xor_bytes(ciphertext, _enc_keystream(enc_key, nonce, len(ciphertext)))


def _maybe_decrypt(raw: bytes) -> bytes:
    """Decrypt if the blob carries the encryption magic; otherwise return it
    unchanged (legacy plaintext, transparently readable during migration)."""
    if raw.startswith(ENC_MAGIC):
        return _decrypt_bytes(raw)
    return raw


# Decrypted file contents, keyed by path and validated against the file's
# (mtime, size) so a file replaced behind our back (restore, manual edit) is
# re-read. Decryption is by far the most expensive part of serving a request,
# and clients poll the open list every few seconds. Holds plaintext in
# memory, which the process necessarily does anyway (as does the key).
_PLAIN_CACHE_MAX_BYTES = 64 * 1024 * 1024
_plain_cache: dict[str, tuple[tuple[int, int], bytes]] = {}
_plain_cache_bytes = 0


def _file_sig(path: Path) -> tuple[int, int]:
    st = os.stat(path)
    return (st.st_mtime_ns, st.st_size)


def _plain_cache_put(path: Path, sig: tuple[int, int], plaintext: bytes) -> None:
    global _plain_cache_bytes
    key = str(path)
    old = _plain_cache.pop(key, None)
    if old is not None:
        _plain_cache_bytes -= len(old[1])
    if _plain_cache_bytes + len(plaintext) > _PLAIN_CACHE_MAX_BYTES:
        _plain_cache.clear()
        _plain_cache_bytes = 0
    if len(plaintext) <= _PLAIN_CACHE_MAX_BYTES:
        _plain_cache[key] = (sig, plaintext)
        _plain_cache_bytes += len(plaintext)


def _read_data_file(path: Path):
    """Read + decrypt a list/users JSON file and parse it. Always returns a
    freshly parsed object, so callers are free to mutate it."""
    sig = _file_sig(path)
    hit = _plain_cache.get(str(path))
    if hit is not None and hit[0] == sig:
        plaintext = hit[1]
    else:
        plaintext = _maybe_decrypt(path.read_bytes())
        _plain_cache_put(path, sig, plaintext)
    return json.loads(plaintext.decode("utf-8"))


def _write_data_file(path: Path, obj) -> None:
    """Atomically write a list/users object as JSON. Encrypts if a key exists;
    otherwise writes plaintext (bootstrap mode, before encryption is enabled)."""
    payload = json.dumps(obj, indent=2, ensure_ascii=False).encode("utf-8")
    blob = _encrypt_bytes(payload) if _key_present() else payload
    fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(blob)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    _plain_cache_put(path, _file_sig(path), payload)


def _migrate_encrypt_at_rest() -> int:
    """Encrypt any still-plaintext list/users files in place, without altering
    their contents (no version bump). Idempotent — already-encrypted files are
    skipped. Returns the number of files newly encrypted. Invoked explicitly
    via `--encrypt-existing`, never automatically."""
    count = 0
    for path in DATA_DIR.glob("*.json"):
        try:
            raw = path.read_bytes()
            if raw.startswith(ENC_MAGIC):
                continue
            blob = _encrypt_bytes(raw)
            fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(blob)
                os.replace(tmp, path)
            except BaseException:
                if os.path.exists(tmp):
                    os.unlink(tmp)
                raise
            count += 1
        except Exception as e:
            print(f"[klaar] encrypt-at-rest failed for {path.name}: {e}", flush=True)
    return count


def _encrypted_data_exists() -> bool:
    """True if any data file on disk is already encrypted."""
    for path in DATA_DIR.glob("*.json"):
        try:
            with open(path, "rb") as f:
                if f.read(len(ENC_MAGIC)) == ENC_MAGIC:
                    return True
        except OSError:
            continue
    return False


def _ensure_key_exists() -> bytes:
    """Return the master key bytes, generating the file if it doesn't exist.
    When called from the server process this produces a key owned by the same
    user the server runs as (so the server can read it). Never clobbers."""
    global _enc_key_cache
    if not _key_present():
        _ENC_KEY_PATH.write_bytes(secrets.token_bytes(32))
        try:
            os.chmod(_ENC_KEY_PATH, 0o600)
        except OSError:
            pass
        _enc_key_cache = None  # force reload from the new file
    return _enc_master_key()


def _require_key_or_exit() -> None:
    """Fatal-exit if the encryption key is missing. Used by the --encrypt-existing
    CLI path, which needs a key to encrypt with."""
    if not _key_present():
        sys.stderr.write(
            f"\n[klaar] FATAL: encryption key not found at {_ENC_KEY_PATH}\n"
            f"  Generate one with:   python server.py --gen-key\n"
            f"  (or use the admin 'Encrypt existing data' action in the web UI)\n\n"
        )
        raise SystemExit(1)


def _startup_encryption_check() -> None:
    """Run at startup (dev server and gunicorn import).

    - Key present  -> verify it can decrypt existing data (crash if wrong).
    - No key, but encrypted data exists -> crash (don't strand it).
    - No key and no encrypted data -> bootstrap: boot in plaintext mode and
      warn. Encryption is enabled later via the admin 'Encrypt existing data'
      action (or the CLI), which generates the key as the server's own user.
    """
    if _key_present():
        _verify_key_or_exit()
    elif _encrypted_data_exists():
        sys.stderr.write(
            f"\n[klaar] FATAL: encrypted data is present but the key at\n"
            f"  {_ENC_KEY_PATH} is missing. Refusing to start. Restore the key.\n\n"
        )
        raise SystemExit(1)
    else:
        print(
            "[klaar] No encryption key present - data is stored as PLAINTEXT. "
            "Enable encryption via the admin 'Encrypt existing data' action.",
            flush=True,
        )


def _verify_key_or_exit() -> None:
    """If any encrypted data file exists, confirm the loaded key can actually
    decrypt it — catches the 'wrong key restored' case before serving."""
    for path in DATA_DIR.glob("*.json"):
        try:
            raw = path.read_bytes()
        except OSError:
            continue
        if not raw.startswith(ENC_MAGIC):
            continue  # plaintext (not yet migrated) — nothing to verify
        try:
            _decrypt_bytes(raw)
            return  # one good decrypt is enough
        except Exception:
            sys.stderr.write(
                f"\n[klaar] FATAL: key at {_ENC_KEY_PATH} cannot decrypt {path.name}.\n"
                f"  The wrong key is almost certainly present. Refusing to start\n"
                f"  to avoid stranding or corrupting data. Restore the correct key.\n\n"
            )
            raise SystemExit(1)


def _gen_key_file() -> None:
    """Create a new master key, refusing to clobber an existing one."""
    if _key_present():
        print(f"Key already exists at {_ENC_KEY_PATH} - not overwriting.")
        return
    _ENC_KEY_PATH.write_bytes(secrets.token_bytes(32))
    try:
        os.chmod(_ENC_KEY_PATH, 0o600)
    except OSError:
        pass
    print(f"Generated new encryption key at {_ENC_KEY_PATH}")
    print("BACK THIS UP somewhere safe (e.g. a password manager). If it is lost,")
    print("all encrypted lists and user accounts become permanently unreadable.")


UNDO_LIMIT = 50
MIN_PASSWORD_LENGTH = 10  # applies when a password is set; existing ones keep working
MAX_DEPTH = 20
MAX_USERNAME_LENGTH = 64
_undo_stacks: dict[str, list] = defaultdict(list)
_redo_stacks: dict[str, list] = defaultdict(list)

# Valid ID pattern — hex strings only, prevents path traversal
_SAFE_ID = re.compile(r"^[a-f0-9]{1,24}$")


def _valid_id(id_str) -> bool:
    return isinstance(id_str, str) and bool(_SAFE_ID.match(id_str))


# ---------------------------------------------------------------------------
# Daily backups
#
# On the first request of each calendar day, we snapshot every JSON file in
# data/ into data/backups/YYYY-MM-DD.tar.gz, then prune to the most recent
# BACKUP_RETENTION_COUNT archives. Lazy trigger means days with no traffic
# don't generate backups (nothing has changed anyway), and a long offline
# period leaves the most recent N daily versions intact rather than rolling
# them off by date.
# ---------------------------------------------------------------------------

_BACKUP_NAME_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})\.tar\.gz$")
_last_backup_check_day: str = ""


def _today_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _ensure_daily_backup() -> None:
    """Create today's backup if not already present, and prune to the most
    recent BACKUP_RETENTION_COUNT archives. Cheap on the hot path: once the
    day's check has passed, this returns immediately for the rest of the day."""
    global _last_backup_check_day
    today = _today_iso()
    if _last_backup_check_day == today:
        return
    BACKUP_DIR.mkdir(exist_ok=True)
    target = BACKUP_DIR / f"{today}.tar.gz"
    if not target.exists():
        tmp_fd, tmp_name = tempfile.mkstemp(dir=BACKUP_DIR, suffix=".tar.gz.tmp")
        os.close(tmp_fd)
        tmp_path = Path(tmp_name)
        try:
            with tarfile.open(tmp_path, "w:gz") as tar:
                for path in sorted(DATA_DIR.glob("*.json")):
                    tar.add(path, arcname=path.name)
            os.replace(tmp_path, target)
        except BaseException:
            if tmp_path.exists():
                tmp_path.unlink()
            raise
    # Prune to keep only the most recent N archives
    archives = sorted(
        (p for p in BACKUP_DIR.glob("*.tar.gz") if _BACKUP_NAME_RE.match(p.name)),
        key=lambda p: p.name,
        reverse=True,
    )
    for old in archives[BACKUP_RETENTION_COUNT:]:
        try:
            old.unlink()
        except OSError:
            pass
    _last_backup_check_day = today


# ---------------------------------------------------------------------------
# Request serialisation
#
# Every mutation is a read-modify-write of a whole JSON file, and the undo
# stacks live in this process's memory. One request at a time keeps that
# correct under any threaded server (the Flask dev server, gunicorn gthread).
# It does NOT make multiple worker *processes* safe — run exactly one worker
# (see run-klaar.sh). Requests are short, so the lock costs nothing in practice.
# ---------------------------------------------------------------------------

_request_lock = threading.RLock()


@app.before_request
def _serialise_requests():
    _request_lock.acquire()
    g.holds_request_lock = True


@app.teardown_request
def _release_request_lock(exc):
    if g.pop("holds_request_lock", False):
        _request_lock.release()


@app.before_request
def _backup_hook():
    """Lazy daily-backup trigger. Failure is logged-and-ignored so a backup
    problem never blocks normal request handling."""
    try:
        _ensure_daily_backup()
    except Exception as e:
        # stderr only; don't propagate — keeping the app responsive matters
        # more than failing loudly on a backup hiccup.
        print(f"[klaar] daily backup failed: {e}", flush=True)


# ---------------------------------------------------------------------------
# User management
# ---------------------------------------------------------------------------

def _load_users() -> list[dict]:
    if not USERS_FILE.exists():
        return []
    return _read_data_file(USERS_FILE)


def _save_users(users: list[dict]) -> None:
    _write_data_file(USERS_FILE, users)


def _find_user(username: str) -> dict | None:
    for u in _load_users():
        if u["username"] == username:
            return u
    return None


def _find_user_by_id(user_id: str) -> dict | None:
    for u in _load_users():
        if u["id"] == user_id:
            return u
    return None


def _current_user() -> dict | None:
    uid = session.get("user_id")
    if not uid:
        return None
    user = _find_user_by_id(uid)
    # A password change bumps the user's session_version, which orphans every
    # cookie issued before it. Cookies/users predating this field both read
    # as 0, so introducing it logged nobody out.
    if user is not None and session.get("sv", 0) != user.get("session_version", 0):
        return None
    return user


def _start_session(user: dict) -> None:
    session.clear()
    session.permanent = True
    session["user_id"] = user["id"]
    session["sv"] = user.get("session_version", 0)


# ---------------------------------------------------------------------------
# Login throttling
#
# In-memory sliding window of failed attempts, per username and per client
# address. Per-process and lost on restart, which is fine for the single
# gunicorn worker this app runs under. The per-address limit is deliberately
# loose: behind a reverse proxy every client can share one remote_addr, in
# which case it degrades to a site-wide cap on guessing rather than locking
# everyone out after a handful of typos.
# ---------------------------------------------------------------------------

LOGIN_WINDOW_SECONDS = 15 * 60
LOGIN_MAX_FAILURES_PER_USER = 10
LOGIN_MAX_FAILURES_PER_ADDR = 100
_login_failures: dict[str, list[float]] = defaultdict(list)


def _login_keys(username: str) -> list[tuple[str, int]]:
    return [
        ("u:" + username.strip().lower()[:200], LOGIN_MAX_FAILURES_PER_USER),
        ("a:" + (request.remote_addr or "?"), LOGIN_MAX_FAILURES_PER_ADDR),
    ]


def _login_retry_after(username: str) -> int:
    """Seconds until another attempt is allowed, or 0 if not throttled."""
    now = time.monotonic()
    wait = 0
    for key, limit in _login_keys(username):
        recent = [t for t in _login_failures.get(key, ()) if now - t < LOGIN_WINDOW_SECONDS]
        if recent:
            _login_failures[key] = recent
        else:
            _login_failures.pop(key, None)
        if len(recent) >= limit:
            wait = max(wait, int(LOGIN_WINDOW_SECONDS - (now - recent[-limit])) + 1)
    return wait


def _note_login_failure(username: str) -> None:
    now = time.monotonic()
    if len(_login_failures) > 10000:  # bound memory under a username-spraying attack
        _login_failures.clear()
    for key, _ in _login_keys(username):
        _login_failures[key].append(now)


def _require_auth(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        user = _current_user()
        if not user:
            return jsonify({"error": "unauthorized"}), 401
        return f(*args, **kwargs)
    return decorated


def _has_setup_completed() -> bool:
    return USERS_FILE.exists() and len(_load_users()) > 0


# ---------------------------------------------------------------------------
# List helpers
# ---------------------------------------------------------------------------

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _list_path(list_id: str) -> Path:
    return DATA_DIR / f"{list_id}.json"


def _load_list(list_id: str) -> dict | None:
    if not _valid_id(list_id):
        return None
    path = _list_path(list_id)
    if not path.exists():
        return None
    data = _read_data_file(path)
    _ensure_tags(data)
    _migrate_list_fields(data)
    return data


def _snapshot(data: dict) -> dict:
    return {
        "items": copy.deepcopy(data["items"]),
        "tags": copy.deepcopy(data["tags"]),
    }


def _push_undo(list_id: str, snapshot: dict) -> None:
    stack = _undo_stacks[list_id]
    stack.append(snapshot)
    if len(stack) > UNDO_LIMIT:
        stack.pop(0)
    _redo_stacks[list_id].clear()


def _load_and_snapshot(list_id: str) -> tuple[dict, dict] | tuple[None, None]:
    data = _load_list(list_id)
    if data is None:
        return None, None
    return data, _snapshot(data)


def _save_with_undo(data: dict, snapshot: dict) -> None:
    _push_undo(data["id"], snapshot)
    _save_list(data)


def _save_list(data: dict) -> None:
    data["version"] = data.get("version", 0) + 1
    _write_data_file(_list_path(data["id"]), data)


def _new_item(text: str, depth: int = 0) -> dict:
    return {
        "id": uuid.uuid4().hex[:12],
        "text": text,
        "done": False,
        "depth": depth,
        "created": _now(),
        "completed": None,
        "tags": [],
    }


def _find_item(items: list[dict], item_id: str) -> dict | None:
    for item in items:
        if item["id"] == item_id:
            return item
    return None


TAG_COLORS = [
    "#e74c3c", "#e67e22", "#f1c40f", "#2ecc71", "#1abc9c",
    "#3498db", "#9b59b6", "#e84393", "#6c5ce7", "#00b894",
]


def _ensure_tags(data: dict) -> None:
    if "tags" not in data:
        data["tags"] = []
    for item in data.get("items", []):
        item["tags"] = [
            t if isinstance(t, dict) else {"id": t, "value": None}
            for t in item.get("tags", [])
        ]


def _migrate_list_fields(data: dict) -> None:
    """Backfill any list-data fields added in later versions onto on-disk
    lists that predate them. Called from every code path that loads a list.
    Add a new block here whenever a feature introduces a new list field."""
    if "owner" not in data:
        data["owner"] = None
    if "shared_with" not in data:
        data["shared_with"] = []
    if "views" not in data:
        data["views"] = []
    if "api_token" not in data:
        data["api_token"] = None
        data["api_token_created_at"] = None
        data["api_token_last_used_at"] = None


def _ensure_contacts(user: dict) -> None:
    """Ensure user has contacts and contact request fields (migration)."""
    if "contacts" not in user:
        user["contacts"] = []
    if "contact_requests_in" not in user:
        user["contact_requests_in"] = []
    if "contact_requests_out" not in user:
        user["contact_requests_out"] = []


def _load_contact_pair(user: dict):
    """Load users list and resolve me + target for contact request operations.
    Returns (users, me, target, error_response)."""
    body = _body()
    target_id = _str(body, "user_id")
    users = _load_users()
    me = next((u for u in users if u["id"] == user["id"]), None)
    target = next((u for u in users if u["id"] == target_id), None)
    if target is None:
        return None, None, None, (jsonify({"error": "user not found"}), 404)
    _ensure_contacts(me)
    _ensure_contacts(target)
    return users, me, target, None


def _delete_user_data(uid: str, users: list) -> None:
    """Delete a user's owned lists and clean up contact references."""
    for path in list(DATA_DIR.glob("*.json")):
        if path.name == "users.json":
            continue
        try:
            data = _read_data_file(path)
            if data.get("owner") == uid:
                path.unlink()
        except (ValueError, KeyError):
            pass
    for other in users:
        if other["id"] == uid:
            continue
        _ensure_contacts(other)
        other["contacts"] = [c for c in other["contacts"] if c != uid]
        other["contact_requests_in"] = [c for c in other["contact_requests_in"] if c != uid]
        other["contact_requests_out"] = [c for c in other["contact_requests_out"] if c != uid]


def _next_tag_color(data: dict) -> str:
    used = {t["color"] for t in data["tags"]}
    for c in TAG_COLORS:
        if c not in used:
            return c
    return TAG_COLORS[len(data["tags"]) % len(TAG_COLORS)]


def _apply_item_fields(item: dict, fields: dict) -> None:
    if "text" in fields:
        item["text"] = _str(fields, "text", max_len=MAX_TEXT_LENGTH)
    if "done" in fields:
        was_done = item["done"]
        item["done"] = bool(fields["done"])
        if item["done"] and not was_done:
            item["completed"] = _now()
        elif not item["done"] and was_done:
            item["completed"] = None
    if "depth" in fields:
        item["depth"] = max(0, min(MAX_DEPTH, _int(fields, "depth")))
    if "tags" in fields:
        item["tags"] = _clean_item_tags(fields["tags"])


def _can_access(data: dict, user: dict) -> bool:
    """Check if user can read this list."""
    if data["owner"] is None:
        return True  # legacy unowned lists
    if data["owner"] == user["id"]:
        return True
    for s in data.get("shared_with", []):
        if s["user_id"] == user["id"]:
            return True
    return False


_PERM_MIGRATE = {"read": "view", "write": "edit"}

def _get_permission(data: dict, user: dict) -> str:
    """Return the user's permission level: 'edit', 'check', 'view', or 'none'."""
    if data["owner"] is None:
        return "edit"
    if data["owner"] == user["id"]:
        return "edit"
    for s in data.get("shared_with", []):
        if s["user_id"] == user["id"]:
            p = s.get("permission", "view")
            return _PERM_MIGRATE.get(p, p)
    return "none"


_SHARE_PERMISSIONS = {"view", "check", "edit"}


def _clean_shared_with(raw) -> list[dict] | None:
    """Validate a client-supplied shared_with list, returning a normalised
    copy or None if it is malformed. Every list-enumerating endpoint walks
    this structure for every list on disk, so one bad entry would otherwise
    break those endpoints for all users."""
    if not isinstance(raw, list):
        return None
    out = []
    for s in raw:
        if not isinstance(s, dict):
            return None
        uid = s.get("user_id")
        perm = s.get("permission")
        if not isinstance(uid, str) or not _valid_id(uid) or not isinstance(perm, str):
            return None
        perm = _PERM_MIGRATE.get(perm, perm)
        if perm not in _SHARE_PERMISSIONS:
            return None
        out.append({"user_id": uid, "permission": perm})
    return out


def _is_owner(data: dict, user: dict) -> bool:
    """Owner of the list (legacy unowned lists count as owned by everyone)."""
    return data["owner"] is None or data["owner"] == user["id"]


def _can_write(data: dict, user: dict) -> bool:
    """Check if user can fully modify this list."""
    return _get_permission(data, user) == "edit"


# ---------------------------------------------------------------------------
# List-scoped API token auth
# ---------------------------------------------------------------------------

def _bearer_token() -> str | None:
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:].strip() or None
    tok = request.args.get("token", "").strip()
    return tok or None


def _token_matches(expected: str, presented: str) -> bool:
    return secrets.compare_digest(expected.encode("utf-8"), presented.encode("utf-8"))


def _check_list_token(data: dict) -> bool:
    """If the request carries a valid list API token for this list, mark it
    used (in-memory; caller persists) and return True."""
    expected = data.get("api_token")
    if not expected:
        return False
    presented = _bearer_token()
    if not presented:
        return False
    if not _token_matches(expected, presented):
        return False
    data["api_token_last_used_at"] = _now()
    return True


def _authorize_list_write(list_id: str):
    """Authorize a write operation on a list. Accepts session+edit permission
    or a matching list API token. Returns (data, snapshot, error_response)."""
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return None, None, (jsonify({"error": "list not found"}), 404)
    if _check_list_token(data):
        return data, snap, None
    user = _current_user()
    if not user:
        return None, None, (jsonify({"error": "unauthorized"}), 401)
    if not _can_write(data, user):
        return None, None, (jsonify({"error": "forbidden"}), 403)
    return data, snap, None


def _list_for_response(data: dict) -> dict:
    """Strip the api_token (and timestamps) before returning list data to a
    client — the token is fetched via its own owner-only endpoint."""
    out = dict(data)
    out.pop("api_token", None)
    out.pop("api_token_created_at", None)
    out.pop("api_token_last_used_at", None)
    return out


def _verbose_response() -> bool:
    """True if the caller wants the full list back from a bulk-mutation
    endpoint. Default is a compact ack to keep responses small for AI /
    scripted consumers (the web UI ignores these responses and re-syncs
    via a separate GET, so the trim is free)."""
    return request.args.get("verbose") == "1"


def _authorize_list_read(list_id: str):
    """Authorize a read operation on a list. Accepts session+access or a
    matching list API token. Returns (data, error_response).

    Note: token "last_used" is only persisted on writes — a read-only
    endpoint will not bump it, both to avoid a disk write per poll and
    because "last write" is the more useful staleness signal."""
    data = _load_list(list_id)
    if data is None:
        return None, (jsonify({"error": "not found"}), 404)
    expected = data.get("api_token")
    presented = _bearer_token()
    if expected and presented and _token_matches(expected, presented):
        return data, None
    user = _current_user()
    if not user:
        return None, (jsonify({"error": "unauthorized"}), 401)
    if not _can_access(data, user):
        return None, (jsonify({"error": "not found"}), 404)
    return data, None


# ---------------------------------------------------------------------------
# Auth pages & endpoints
# ---------------------------------------------------------------------------

@app.route("/.well-known/acme-challenge/<path:filename>")
def acme_challenge(filename):
    """Let's Encrypt challenge passthrough for NFSN."""
    return send_from_directory("/home/public/.well-known/acme-challenge", filename)


@app.route("/")
def index():
    if not _has_setup_completed():
        return send_from_directory("static", "setup.html")
    if not _current_user():
        return send_from_directory("static", "login.html")
    return send_from_directory("static", "index.html")


@app.route("/user")
def user_page():
    if not _current_user():
        return send_from_directory("static", "login.html")
    return send_from_directory("static", "user.html")


@app.route("/help")
def help_page():
    return send_from_directory("static", "help.html")


@app.route("/api/docs")
def api_docs():
    """Serve the public API reference as plain markdown.

    Public (no auth) — it's reference material, not data. Intended audience
    is anyone holding a list API token (typically an AI assistant) who needs
    to learn the endpoint shapes without reading the source."""
    path = Path(app.static_folder) / "api-docs.md"
    body = path.read_text(encoding="utf-8")
    return body, 200, {"Content-Type": "text/markdown; charset=utf-8"}


@app.post("/api/setup")
def setup():
    """Create the first (admin) user."""
    if _has_setup_completed():
        return jsonify({"error": "already set up"}), 400
    body = _body()
    username = _str(body, "username", max_len=MAX_USERNAME_LENGTH).strip()
    password = _str(body, "password")
    display = _str(body, "display_name", max_len=200).strip() or username
    if not username or not password:
        return jsonify({"error": "username and password required"}), 400
    if len(password) < MIN_PASSWORD_LENGTH:
        return jsonify({"error": f"password must be at least {MIN_PASSWORD_LENGTH} characters"}), 400
    user = {
        "id": uuid.uuid4().hex[:12],
        "username": username,
        "password_hash": generate_password_hash(password),
        "display_name": display,
        "admin": True,
        "created": _now(),
    }
    _save_users([user])
    _start_session(user)
    # Claim any existing unowned lists
    for path in DATA_DIR.glob("*.json"):
        if path.name == "users.json":
            continue
        try:
            data = _read_data_file(path)
            if data.get("owner") is None:
                data["owner"] = user["id"]
                _save_list(data)
        except (ValueError, KeyError):
            pass
    return jsonify({"ok": True}), 201


def _registration_is_open(invite_token: str | None) -> bool:
    # Globally open if .registration_open (no suffix) exists
    if (DATA_DIR / ".registration_open").exists():
        return True
    # Otherwise look for .registration_open_<token> matching the supplied invite
    if not invite_token:
        return False
    # Only allow tokens that look plausible to avoid filesystem trickery
    if not re.match(r"^[A-Za-z0-9_-]{4,64}$", invite_token):
        return False
    return (DATA_DIR / f".registration_open_{invite_token}").exists()


@app.get("/api/registration-status")
def registration_status():
    invite = request.args.get("invite")
    return jsonify({"open": _registration_is_open(invite)})


_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _valid_email(s: str) -> bool:
    return bool(_EMAIL_RE.match(s or ""))


@app.post("/api/register")
def register():
    body = _body()
    invite = body.get("invite_token")
    if invite is not None and not isinstance(invite, str):
        _bad("invite_token must be a string")
    if not _registration_is_open(invite):
        return jsonify({"error": "registration is closed"}), 403
    username = _str(body, "username", max_len=MAX_USERNAME_LENGTH).strip()
    password = _str(body, "password")
    display = _str(body, "display_name", max_len=200).strip() or username
    email = _str(body, "email", max_len=254).strip()
    if not username or not password:
        return jsonify({"error": "username and password required"}), 400
    if not _valid_email(email):
        return jsonify({"error": "a valid email address is required"}), 400
    if len(password) < MIN_PASSWORD_LENGTH:
        return jsonify({"error": f"password must be at least {MIN_PASSWORD_LENGTH} characters"}), 400
    if _find_user(username):
        return jsonify({"error": "username already exists"}), 400
    users = _load_users()
    new_user = {
        "id": uuid.uuid4().hex[:12],
        "username": username,
        "password_hash": generate_password_hash(password),
        "display_name": display,
        "email": email,
        "admin": False,
        "created": _now(),
    }
    users.append(new_user)
    _save_users(users)
    # A token-scoped invite is single-use: consume its marker on success so a
    # leaked link can't be reused. Global open registration (no token) stays.
    if invite:
        marker = _invite_marker_path(invite)
        if marker is not None and marker.exists():
            try:
                marker.unlink()
            except OSError:
                pass
    _start_session(new_user)
    return jsonify({"ok": True}), 201


# ---------------------------------------------------------------------------
# Invite tokens (admin-only) — markers live as data/.registration_open_<token>
# ---------------------------------------------------------------------------

_INVITE_PREFIX = ".registration_open_"
_INVITE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}$")


def _invite_marker_path(token: str) -> Path | None:
    """Path for an invite token's marker, or None if the token is malformed
    (guards against path traversal via the token)."""
    if not token or not _INVITE_TOKEN_RE.match(token):
        return None
    return DATA_DIR / f"{_INVITE_PREFIX}{token}"


@app.get("/api/admin/invites")
@_require_auth
def list_invites():
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    out = []
    for p in sorted(DATA_DIR.glob(f"{_INVITE_PREFIX}*")):
        token = p.name[len(_INVITE_PREFIX):]
        if not _INVITE_TOKEN_RE.match(token):
            continue
        meta = {}
        try:
            meta = json.loads(p.read_text(encoding="utf-8") or "{}")
        except (ValueError, OSError):
            meta = {}
        out.append({
            "token": token,
            "label": meta.get("label", ""),
            "created_at": meta.get("created_at"),
        })
    return jsonify({
        "invites": out,
        "global_open": (DATA_DIR / ".registration_open").exists(),
    })


@app.post("/api/admin/invites")
@_require_auth
def create_invite():
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    body = _body()
    label = str(body.get("label", "")).strip()[:100]
    token = secrets.token_urlsafe(12)
    path = _invite_marker_path(token)
    if path is None:
        return jsonify({"error": "token generation failed"}), 500
    meta = {"label": label, "created_at": _now(), "created_by": user["id"]}
    path.write_text(json.dumps(meta), encoding="utf-8")
    return jsonify({"token": token, "label": label, "created_at": meta["created_at"]})


@app.delete("/api/admin/invites/<token>")
@_require_auth
def delete_invite(token: str):
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    path = _invite_marker_path(token)
    if path is None:
        return jsonify({"error": "invalid token"}), 400
    if path.exists():
        try:
            path.unlink()
        except OSError:
            return jsonify({"error": "could not revoke"}), 500
    return "", 204


@app.post("/api/login")
def login():
    body = _body()
    username = _str(body, "username")
    password = _str(body, "password")
    wait = _login_retry_after(username)
    if wait:
        minutes = max(1, round(wait / 60))
        resp = jsonify({"error": f"Too many failed attempts. Try again in about {minutes} minute{'s' if minutes != 1 else ''}."})
        resp.headers["Retry-After"] = str(wait)
        return resp, 429
    user = _find_user(username)
    if not user or not check_password_hash(user["password_hash"], password):
        _note_login_failure(username)
        return jsonify({"error": "invalid credentials"}), 401
    _login_failures.pop("u:" + username.strip().lower()[:200], None)
    _start_session(user)
    return jsonify({"ok": True, "user": {"id": user["id"], "username": user["username"], "display_name": user["display_name"]}})


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/me")
@_require_auth
def me():
    user = _current_user()
    _ensure_contacts(user)
    return jsonify({
        "id": user["id"],
        "username": user["username"],
        "display_name": user["display_name"],
        "email": user.get("email", ""),
        "admin": user.get("admin", False),
        "pending_contacts": len(user["contact_requests_in"]),
    })


@app.get("/api/users")
@_require_auth
def list_users():
    """List all users (admin only)."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "admin required"}), 403
    users = _load_users()
    return jsonify([{
        "id": u["id"],
        "username": u["username"],
        "display_name": u["display_name"],
        "email": u.get("email", ""),
        "admin": u.get("admin", False),
    } for u in users])


@app.patch("/api/me")
@_require_auth
def update_me():
    """Update own profile: display_name and/or password."""
    user = _current_user()
    body = _body()
    users = _load_users()
    u = next((u for u in users if u["id"] == user["id"]), None)
    if u is None:
        return jsonify({"error": "user not found"}), 404

    if "display_name" in body:
        dn = str(body["display_name"]).strip()[:200]
        if dn:
            u["display_name"] = dn

    if "email" in body:
        em = str(body["email"]).strip()
        if not _valid_email(em):
            return jsonify({"error": "a valid email address is required"}), 400
        u["email"] = em

    password_changed = False
    if "new_password" in body:
        current_pw = _str(body, "current_password")
        if not check_password_hash(u["password_hash"], current_pw):
            return jsonify({"error": "current password is incorrect"}), 403
        new_pw = _str(body, "new_password")
        if len(new_pw) < MIN_PASSWORD_LENGTH:
            return jsonify({"error": f"password must be at least {MIN_PASSWORD_LENGTH} characters"}), 400
        u["password_hash"] = generate_password_hash(new_pw)
        # Sign out every other session; keep this one.
        u["session_version"] = u.get("session_version", 0) + 1
        password_changed = True

    if "list_order" in body:
        u["list_order"] = [lid for lid in _id_list(body, "list_order") if _valid_id(lid)]

    _save_users(users)
    if password_changed:
        session["sv"] = u["session_version"]
    return jsonify({
        "id": u["id"],
        "username": u["username"],
        "display_name": u["display_name"],
        "email": u.get("email", ""),
        "admin": u.get("admin", False),
    })


@app.delete("/api/me")
@_require_auth
def delete_me():
    """Delete own account. Requires password confirmation."""
    user = _current_user()
    body = _body()
    password = _str(body, "password")
    users = _load_users()
    u = next((u for u in users if u["id"] == user["id"]), None)
    if u is None:
        return jsonify({"error": "user not found"}), 404
    if not check_password_hash(u["password_hash"], password):
        return jsonify({"error": "incorrect password"}), 403

    _delete_user_data(user["id"], users)
    users = [x for x in users if x["id"] != user["id"]]
    _save_users(users)
    session.clear()
    return "", 204


@app.delete("/api/users/<user_id>")
@_require_auth
def delete_user(user_id: str):
    """Admin: delete another user."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "admin required"}), 403
    if user_id == user["id"]:
        return jsonify({"error": "cannot delete yourself here, use DELETE /api/me"}), 400
    users = _load_users()
    target = next((u for u in users if u["id"] == user_id), None)
    if target is None:
        return jsonify({"error": "user not found"}), 404

    _delete_user_data(user_id, users)
    users = [x for x in users if x["id"] != user_id]
    _save_users(users)
    return "", 204


@app.patch("/api/users/<user_id>")
@_require_auth
def admin_update_user(user_id: str):
    """Admin: update another user (toggle admin, change display name, reset password)."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "admin required"}), 403
    users = _load_users()
    target = next((u for u in users if u["id"] == user_id), None)
    if target is None:
        return jsonify({"error": "user not found"}), 404
    body = _body()

    if "display_name" in body:
        dn = str(body["display_name"]).strip()[:200]
        if dn:
            target["display_name"] = dn
    if "email" in body:
        em = str(body["email"]).strip()
        if not _valid_email(em):
            return jsonify({"error": "a valid email address is required"}), 400
        target["email"] = em
    if "admin" in body:
        target["admin"] = bool(body["admin"])
    if "password" in body:
        pw = _str(body, "password")
        if len(pw) < MIN_PASSWORD_LENGTH:
            return jsonify({"error": f"password must be at least {MIN_PASSWORD_LENGTH} characters"}), 400
        target["password_hash"] = generate_password_hash(pw)
        target["session_version"] = target.get("session_version", 0) + 1
        if target["id"] == user["id"]:
            session["sv"] = target["session_version"]

    _save_users(users)
    return jsonify({
        "id": target["id"],
        "username": target["username"],
        "display_name": target["display_name"],
        "email": target.get("email", ""),
        "admin": target.get("admin", False),
    })


@app.post("/api/users")
@_require_auth
def create_user():
    """Create a new user (admin only)."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "admin required"}), 403
    body = _body()
    username = _str(body, "username", max_len=MAX_USERNAME_LENGTH).strip()
    password = _str(body, "password")
    display = _str(body, "display_name", max_len=200).strip() or username
    email = _str(body, "email", max_len=254).strip()
    if not username or not password:
        return jsonify({"error": "username and password required"}), 400
    if email and not _valid_email(email):
        return jsonify({"error": "email address is not valid"}), 400
    if len(password) < MIN_PASSWORD_LENGTH:
        return jsonify({"error": f"password must be at least {MIN_PASSWORD_LENGTH} characters"}), 400
    if _find_user(username):
        return jsonify({"error": "username already exists"}), 400
    users = _load_users()
    new_user = {
        "id": uuid.uuid4().hex[:12],
        "username": username,
        "password_hash": generate_password_hash(password),
        "display_name": display,
        "email": email,
        "admin": bool(body.get("admin", False)),
        "created": _now(),
    }
    users.append(new_user)
    _save_users(users)
    return jsonify({"id": new_user["id"], "username": username, "display_name": display, "email": email}), 201


# ---------------------------------------------------------------------------
# Contact endpoints
# ---------------------------------------------------------------------------

def _resolve_contact_users(user_ids: list[str], users: list[dict]) -> list[dict]:
    """Resolve a list of user IDs to {id, username, display_name} dicts."""
    by_id = {u["id"]: u for u in users}
    result = []
    for uid in user_ids:
        u = by_id.get(uid)
        if u:
            result.append({
                "id": u["id"],
                "username": u["username"],
                "display_name": u["display_name"],
            })
    return result


@app.get("/api/contacts")
@_require_auth
def get_contacts():
    """Return my contacts, incoming requests, and outgoing requests."""
    user = _current_user()
    users = _load_users()
    me = next((u for u in users if u["id"] == user["id"]), None)
    if me is None:
        return jsonify({"error": "user not found"}), 404
    _ensure_contacts(me)
    return jsonify({
        "contacts": _resolve_contact_users(me["contacts"], users),
        "incoming": _resolve_contact_users(me["contact_requests_in"], users),
        "outgoing": _resolve_contact_users(me["contact_requests_out"], users),
    })


@app.post("/api/contacts/request")
@_require_auth
def send_contact_request():
    """Send a contact request by username."""
    user = _current_user()
    body = _body()
    username = _str(body, "username").strip()
    if not username:
        return jsonify({"error": "username is required"}), 400

    users = _load_users()
    me = next((u for u in users if u["id"] == user["id"]), None)
    target = next((u for u in users if u["username"] == username), None)

    if target is None:
        return jsonify({"error": "user not found"}), 404
    if target["id"] == user["id"]:
        return jsonify({"error": "cannot send a request to yourself"}), 400

    _ensure_contacts(me)
    _ensure_contacts(target)

    if target["id"] in me["contacts"]:
        return jsonify({"error": "already in your contacts"}), 400
    if target["id"] in me["contact_requests_out"]:
        return jsonify({"error": "request already sent"}), 400

    # If they already sent us a request, auto-accept
    if target["id"] in me["contact_requests_in"]:
        me["contact_requests_in"] = [c for c in me["contact_requests_in"] if c != target["id"]]
        target["contact_requests_out"] = [c for c in target["contact_requests_out"] if c != me["id"]]
        me["contacts"].append(target["id"])
        target["contacts"].append(me["id"])
        _save_users(users)
        return jsonify({"ok": True, "auto_accepted": True})

    me["contact_requests_out"].append(target["id"])
    target["contact_requests_in"].append(me["id"])
    _save_users(users)
    return jsonify({"ok": True})


@app.post("/api/contacts/accept")
@_require_auth
def accept_contact_request():
    """Accept an incoming contact request."""
    users, me, target, err = _load_contact_pair(_current_user())
    if err:
        return err

    if target["id"] not in me["contact_requests_in"]:
        return jsonify({"error": "no pending request from this user"}), 400

    me["contact_requests_in"] = [c for c in me["contact_requests_in"] if c != target["id"]]
    target["contact_requests_out"] = [c for c in target["contact_requests_out"] if c != me["id"]]
    me["contacts"].append(target["id"])
    target["contacts"].append(me["id"])
    _save_users(users)
    return jsonify({"ok": True})


@app.post("/api/contacts/decline")
@_require_auth
def decline_contact_request():
    """Decline an incoming contact request."""
    users, me, target, err = _load_contact_pair(_current_user())
    if err:
        return err

    me["contact_requests_in"] = [c for c in me["contact_requests_in"] if c != target["id"]]
    target["contact_requests_out"] = [c for c in target["contact_requests_out"] if c != me["id"]]
    _save_users(users)
    return jsonify({"ok": True})


@app.post("/api/contacts/cancel")
@_require_auth
def cancel_contact_request():
    """Cancel my outgoing contact request."""
    users, me, target, err = _load_contact_pair(_current_user())
    if err:
        return err

    me["contact_requests_out"] = [c for c in me["contact_requests_out"] if c != target["id"]]
    target["contact_requests_in"] = [c for c in target["contact_requests_in"] if c != me["id"]]
    _save_users(users)
    return jsonify({"ok": True})


@app.delete("/api/contacts/<user_id>")
@_require_auth
def remove_contact(user_id: str):
    """Remove a contact from both users."""
    user = _current_user()
    users = _load_users()
    me = next((u for u in users if u["id"] == user["id"]), None)
    target = next((u for u in users if u["id"] == user_id), None)

    if target is None:
        return jsonify({"error": "user not found"}), 404

    _ensure_contacts(me)
    _ensure_contacts(target)

    me["contacts"] = [c for c in me["contacts"] if c != user_id]
    target["contacts"] = [c for c in target["contacts"] if c != me["id"]]
    _save_users(users)
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# List endpoints
# ---------------------------------------------------------------------------

@app.get("/api/lists")
@_require_auth
def get_lists():
    user = _current_user()
    lists = []
    for path in sorted(DATA_DIR.glob("*.json")):
        if path.name == "users.json":
            continue
        try:
            data = _read_data_file(path)
            _migrate_list_fields(data)
            if not _can_access(data, user):
                continue
            lists.append({
                "id": data["id"],
                "name": data["name"],
                "created": data["created"],
                "owner": data.get("owner"),
                "shared": len(data.get("shared_with", [])) > 0,
            })
        except (ValueError, KeyError):
            continue
    # Sort by user's saved list order, pruning stale IDs
    order = user.get("list_order", [])
    if order:
        valid_ids = {l["id"] for l in lists}
        pruned = [lid for lid in order if lid in valid_ids]
        if len(pruned) != len(order):
            users = _load_users()
            u = next((u for u in users if u["id"] == user["id"]), None)
            if u:
                u["list_order"] = pruned
                _save_users(users)
        order_map = {lid: i for i, lid in enumerate(pruned)}
        lists.sort(key=lambda l: order_map.get(l["id"], len(pruned)))
    return jsonify(lists)


@app.post("/api/lists")
@_require_auth
def create_list():
    user = _current_user()
    body = _body()
    name = _str(body, "name", "Untitled", max_len=200).strip() or "Untitled"
    data = {
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "created": _now(),
        "owner": user["id"],
        "shared_with": [],
        "tags": [],
        "items": [],
    }
    _save_list(data)
    return jsonify(_list_for_response(data)), 201


@app.get("/api/lists/<list_id>")
def get_list(list_id: str):
    data, err = _authorize_list_read(list_id)
    if err:
        return err
    return jsonify(_list_for_response(data))


@app.get("/api/lists/<list_id>/version")
def get_list_version(list_id: str):
    data, err = _authorize_list_read(list_id)
    if err:
        return err
    return jsonify({"version": data.get("version", 0)})


@app.patch("/api/lists/<list_id>")
@_require_auth
def update_list(list_id: str):
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    body = _body()
    if "name" in body:
        data["name"] = _str(body, "name", max_len=200).strip() or data["name"]
    if "shared_with" in body and (data["owner"] == user["id"] or user.get("admin")):
        cleaned = _clean_shared_with(body["shared_with"])
        if cleaned is None:
            return jsonify({"error": "invalid shared_with"}), 400
        data["shared_with"] = cleaned
    if "views" in body:
        data["views"] = _clean_views(body["views"])
    if "active_view" in body:
        if body["active_view"] is not None and not isinstance(body["active_view"], str):
            _bad("active_view must be a view id or null")
        data["active_view"] = body["active_view"]
    _save_list(data)
    return jsonify(_list_for_response(data))


@app.get("/api/lists/<list_id>/sharing")
@_require_auth
def get_list_sharing(list_id: str):
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if not _can_access(data, user):
        return jsonify({"error": "not found"}), 404
    users = _load_users()
    by_id = {u["id"]: u for u in users}
    owner = by_id.get(data.get("owner"))
    shared = []
    for s in data.get("shared_with", []):
        u = by_id.get(s["user_id"])
        if u:
            shared.append({
                "user_id": u["id"],
                "username": u["username"],
                "display_name": u["display_name"],
                "permission": s.get("permission", "read"),
            })
    return jsonify({
        "owner": {
            "id": owner["id"],
            "username": owner["username"],
            "display_name": owner["display_name"],
        } if owner else None,
        "is_owner": data.get("owner") == user["id"],
        "shared_with": shared,
    })


@app.post("/api/lists/<list_id>/leave")
@_require_auth
def leave_list(list_id: str):
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if data.get("owner") == user["id"]:
        return jsonify({"error": "owners cannot leave their own list"}), 400
    data["shared_with"] = [s for s in data.get("shared_with", []) if s["user_id"] != user["id"]]
    _save_list(data)
    return jsonify({"ok": True})


@app.delete("/api/lists/<list_id>")
@_require_auth
def delete_list(list_id: str):
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if data["owner"] and data["owner"] != user["id"] and not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    path = _list_path(list_id)
    path.unlink()
    return "", 204


# ---------------------------------------------------------------------------
# Item endpoints
# ---------------------------------------------------------------------------

@app.post("/api/lists/<list_id>/items")
def add_item(list_id: str):
    data, snap, err = _authorize_list_write(list_id)
    if err:
        return err
    body = _body()
    text = _str(body, "text", max_len=MAX_TEXT_LENGTH).strip()
    depth = max(0, min(MAX_DEPTH, _int(body, "depth")))
    item = _new_item(text, depth)
    if body.get("tags") is not None:
        item["tags"] = _clean_item_tags(body["tags"])
    after_id = body.get("after_id")
    before_id = body.get("before_id")
    if before_id and _valid_id(before_id):
        idx = next((i for i, it in enumerate(data["items"]) if it["id"] == before_id), None)
        if idx is not None:
            data["items"].insert(idx, item)
        else:
            data["items"].append(item)
    elif after_id and _valid_id(after_id):
        idx = next((i for i, it in enumerate(data["items"]) if it["id"] == after_id), None)
        if idx is not None:
            data["items"].insert(idx + 1, item)
        else:
            data["items"].append(item)
    else:
        data["items"].append(item)
    _save_with_undo(data, snap)
    return jsonify(item), 201


@app.patch("/api/lists/<list_id>/items/<item_id>")
def update_item(list_id: str, item_id: str):
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    token_ok = _check_list_token(data)
    if token_ok:
        perm = "edit"
    else:
        user = _current_user()
        if not user:
            return jsonify({"error": "unauthorized"}), 401
        perm = _get_permission(data, user)
        if perm == "none" or perm == "view":
            return jsonify({"error": "forbidden"}), 403
    item = _find_item(data["items"], item_id)
    if item is None:
        return jsonify({"error": "item not found"}), 404
    body = _body()
    if perm == "check":
        # Only allow toggling done status
        if set(body.keys()) - {"done"}:
            return jsonify({"error": "forbidden"}), 403
    _apply_item_fields(item, body)
    _save_with_undo(data, snap)
    return jsonify(item)


@app.patch("/api/lists/<list_id>/items")
def bulk_update_items(list_id: str):
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    token_ok = _check_list_token(data)
    if token_ok:
        perm = "edit"
    else:
        user = _current_user()
        if not user:
            return jsonify({"error": "unauthorized"}), 401
        perm = _get_permission(data, user)
        if perm == "none" or perm == "view":
            return jsonify({"error": "forbidden"}), 403
    body = _body()
    updates = _dict_list(body, "updates")
    applied = 0
    for upd in updates:
        if perm == "check" and set(upd.keys()) - {"id", "done"}:
            return jsonify({"error": "forbidden"}), 403
        item = _find_item(data["items"], upd.get("id"))
        if item:
            _apply_item_fields(item, upd)
            applied += 1
    _save_with_undo(data, snap)
    if _verbose_response():
        return jsonify(_list_for_response(data))
    return jsonify({"ok": True, "version": data.get("version", 0), "updated": applied})


@app.delete("/api/lists/<list_id>/items/<item_id>")
def delete_item(list_id: str, item_id: str):
    data, snap, err = _authorize_list_write(list_id)
    if err:
        return err
    before = len(data["items"])
    data["items"] = [it for it in data["items"] if it["id"] != item_id]
    if len(data["items"]) == before:
        return jsonify({"error": "item not found"}), 404
    _save_with_undo(data, snap)
    return "", 204


@app.post("/api/lists/<list_id>/items/bulk-delete")
def bulk_delete_items(list_id: str):
    """Delete multiple items at once. Body: {item_ids: [...]}."""
    data, snap, err = _authorize_list_write(list_id)
    if err:
        return err
    body = _body()
    ids = set(_id_list(body, "item_ids"))
    before = len(data["items"])
    data["items"] = [it for it in data["items"] if it["id"] not in ids]
    deleted = before - len(data["items"])
    _save_with_undo(data, snap)
    if _verbose_response():
        return jsonify(_list_for_response(data))
    return jsonify({"ok": True, "version": data.get("version", 0), "deleted": deleted})


@app.post("/api/lists/<list_id>/items/move-from")
@_require_auth
def move_items(list_id: str):
    dest, dest_snap = _load_and_snapshot(list_id)
    if dest is None:
        return jsonify({"error": "destination list not found"}), 404
    user = _current_user()
    if not _can_write(dest, user):
        return jsonify({"error": "forbidden"}), 403
    body = _body()
    source_id = body.get("source_list_id")
    item_ids = set(_id_list(body, "item_ids"))
    index = _int(body, "index")
    src, src_snap = _load_and_snapshot(source_id)
    if src is None:
        return jsonify({"error": "source list not found"}), 404
    if not _can_write(src, user):
        return jsonify({"error": "forbidden"}), 403

    moved = [it for it in src["items"] if it["id"] in item_ids]
    src["items"] = [it for it in src["items"] if it["id"] not in item_ids]

    dest_tag_ids = {t["id"] for t in dest["tags"]}
    for tag in src["tags"]:
        if tag["id"] not in dest_tag_ids:
            dest["tags"].append(tag)

    index = max(0, min(index, len(dest["items"])))
    for i, it in enumerate(moved):
        dest["items"].insert(index + i, it)

    _save_with_undo(src, src_snap)
    _save_with_undo(dest, dest_snap)
    return jsonify(_list_for_response(dest))


@app.post("/api/lists/<list_id>/items/reorder")
def reorder_items(list_id: str):
    data, snap, err = _authorize_list_write(list_id)
    if err:
        return err
    body = _body()
    items = data["items"]

    if "order" in body:
        # A permutation of the existing items. Ids missing from `order` keep
        # their relative order at the end rather than being silently deleted.
        order = list(dict.fromkeys(_id_list(body, "order")))
        by_id = {it["id"]: it for it in items}
        named = set(order)
        data["items"] = ([by_id[oid] for oid in order if oid in by_id]
                         + [it for it in items if it["id"] not in named])
    else:
        if "item_id" not in body or "index" not in body:
            return jsonify({"error": "item_id and index required"}), 400
        item_id = _str(body, "item_id")
        target_index = _int(body, "index")
        count = max(1, _int(body, "count", 1))
        src = next((i for i, it in enumerate(items) if it["id"] == item_id), None)
        if src is None:
            return jsonify({"error": "item not found"}), 404
        block = items[src:src + count]
        del items[src:src + count]
        target_index = max(0, min(target_index, len(items)))
        for i, it in enumerate(block):
            items.insert(target_index + i, it)

    _save_with_undo(data, snap)
    if _verbose_response():
        return jsonify(_list_for_response(data))
    return jsonify({"ok": True, "version": data.get("version", 0)})


# ---------------------------------------------------------------------------
# Tag endpoints
# ---------------------------------------------------------------------------

@app.post("/api/lists/<list_id>/tags")
@_require_auth
def create_tag(list_id: str):
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    body = _body()
    name = _str(body, "name", max_len=100).strip()
    if not name:
        return jsonify({"error": "name is required"}), 400
    tag = {
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "color": _clean_color(body["color"]) if body.get("color") else _next_tag_color(data),
    }
    data["tags"].append(tag)
    _save_with_undo(data, snap)
    return jsonify(tag), 201


@app.patch("/api/lists/<list_id>/tags/<tag_id>")
@_require_auth
def update_tag(list_id: str, tag_id: str):
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    tag = next((t for t in data["tags"] if t["id"] == tag_id), None)
    if tag is None:
        return jsonify({"error": "tag not found"}), 404
    body = _body()
    if "name" in body:
        tag["name"] = _str(body, "name", max_len=100).strip() or tag["name"]
    if "color" in body:
        tag["color"] = _clean_color(body["color"])
    _save_with_undo(data, snap)
    return jsonify(tag)


@app.post("/api/lists/<list_id>/tags/reorder")
@_require_auth
def reorder_tags(list_id: str):
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    body = _body()
    order = list(dict.fromkeys(_id_list(body, "order")))
    by_id = {t["id"]: t for t in data["tags"]}
    named = set(order)
    # Tags missing from `order` are kept (at the end), never dropped: a stale
    # client reordering must not delete a tag someone else just created.
    data["tags"] = ([by_id[tid] for tid in order if tid in by_id]
                    + [t for t in data["tags"] if t["id"] not in named])
    _save_with_undo(data, snap)
    return jsonify(_list_for_response(data))


@app.delete("/api/lists/<list_id>/tags/<tag_id>")
@_require_auth
def delete_tag(list_id: str, tag_id: str):
    data, snap = _load_and_snapshot(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    data["tags"] = [t for t in data["tags"] if t["id"] != tag_id]
    for item in data["items"]:
        item["tags"] = [t for t in item["tags"] if t.get("id") != tag_id]
    _save_with_undo(data, snap)
    return "", 204


# ---------------------------------------------------------------------------
# Undo / Redo
# ---------------------------------------------------------------------------

@app.post("/api/lists/<list_id>/undo")
@_require_auth
def undo(list_id: str):
    stack = _undo_stacks.get(list_id)
    if not stack:
        return jsonify({"error": "nothing to undo"}), 400
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    _redo_stacks[list_id].append(_snapshot(data))
    prev = stack.pop()
    data["items"] = prev["items"]
    data["tags"] = prev["tags"]
    _save_list(data)
    return jsonify(_list_for_response(data))


@app.post("/api/lists/<list_id>/redo")
@_require_auth
def redo(list_id: str):
    stack = _redo_stacks.get(list_id)
    if not stack:
        return jsonify({"error": "nothing to redo"}), 400
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "list not found"}), 404
    user = _current_user()
    if not _can_write(data, user):
        return jsonify({"error": "forbidden"}), 403
    _undo_stacks[list_id].append(_snapshot(data))
    nxt = stack.pop()
    data["items"] = nxt["items"]
    data["tags"] = nxt["tags"]
    _save_list(data)
    return jsonify(_list_for_response(data))


# ---------------------------------------------------------------------------
# Gather
# ---------------------------------------------------------------------------

@app.post("/api/lists/<list_id>/items/gather")
def gather_items(list_id: str):
    """Gather items with matching names at the same depth under the target.
    Body: {item_id}. Merges children of duplicates into the target item.
    """
    data, snap, err = _authorize_list_write(list_id)
    if err:
        return err
    body = _body()
    target_id = body.get("item_id")
    items = data["items"]

    target_idx = next((i for i, it in enumerate(items) if it["id"] == target_id), None)
    if target_idx is None:
        return jsonify({"error": "item not found"}), 404

    target = items[target_idx]
    target_name = target["text"].strip().lower()
    target_depth = target["depth"]

    # Determine search scope for non-root items
    scope_start = 0
    scope_end = len(items)
    if target_depth > 0:
        # Find parent
        for i in range(target_idx - 1, -1, -1):
            if items[i]["depth"] < target_depth:
                scope_start = i + 1
                # Find parent's hierarchy end
                parent_depth = items[i]["depth"]
                scope_end = i + 1
                while scope_end < len(items) and items[scope_end]["depth"] > parent_depth:
                    scope_end += 1
                break

    # Find matching items at the same depth
    def _child_range(idx):
        d = items[idx]["depth"]
        end = idx + 1
        while end < len(items) and items[end]["depth"] > d:
            end += 1
        return idx + 1, end

    # Collect matches and their children
    indices_to_remove = set()
    children_to_gather = []  # (original_index, item) pairs for ordering

    for i in range(scope_start, scope_end):
        if i == target_idx:
            continue
        if items[i]["depth"] != target_depth:
            continue
        if items[i]["text"].strip().lower() != target_name:
            continue
        # Found a match — collect its children and mark for removal
        c_start, c_end = _child_range(i)
        for c in range(c_start, c_end):
            children_to_gather.append((c, items[c]))
            indices_to_remove.add(c)
        indices_to_remove.add(i)

    if not indices_to_remove:
        if _verbose_response():
            return jsonify(_list_for_response(data))
        return jsonify({"ok": True, "version": data.get("version", 0), "removed": 0})

    # Sort gathered children by original position
    children_to_gather.sort(key=lambda x: x[0])
    gathered = [it for _, it in children_to_gather]

    # Find target's child end
    _, target_child_end = _child_range(target_idx)

    # Build new items list: keep everything except removed items,
    # insert gathered children after target's existing children
    new_items = []
    for i, it in enumerate(items):
        if i in indices_to_remove:
            continue
        new_items.append(it)
        if i == target_child_end - 1 or (target_child_end == target_idx + 1 and i == target_idx):
            new_items.extend(gathered)

    removed_count = sum(1 for i in indices_to_remove if items[i]["depth"] == target_depth)
    data["items"] = new_items
    _save_with_undo(data, snap)
    if _verbose_response():
        return jsonify(_list_for_response(data))
    return jsonify({"ok": True, "version": data.get("version", 0), "removed": removed_count})


# ---------------------------------------------------------------------------
# Bulk add
# ---------------------------------------------------------------------------

@app.post("/api/lists/<list_id>/items/bulk-add")
def bulk_add_items(list_id: str):
    """Add multiple items at once. Body: {items: [{text, depth?, done?, tags?}]}.

    `tags` (optional) is a list of {id, value?} objects; tag IDs must exist in
    the list's tag definitions. Items are appended in order — hierarchy is
    expressed via the `depth` attribute combined with relative position."""
    data, snap, err = _authorize_list_write(list_id)
    if err:
        return err
    body = _body()
    new_items = _dict_list(body, "items")
    valid_tag_ids = {t["id"] for t in data.get("tags", [])}
    added_ids = []
    for ni in new_items:
        text = _str(ni, "text", max_len=MAX_TEXT_LENGTH).strip()
        depth = max(0, min(MAX_DEPTH, _int(ni, "depth")))
        item = _new_item(text, depth)
        if ni.get("done"):
            item["done"] = True
            item["completed"] = _now()
        if isinstance(ni.get("tags"), list):
            cleaned = []
            for t in ni["tags"]:
                if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"] in valid_tag_ids:
                    cleaned.append(t)
            item["tags"] = _clean_item_tags(cleaned)
        data["items"].append(item)
        added_ids.append(item["id"])
    _save_with_undo(data, snap)
    if _verbose_response():
        return jsonify(_list_for_response(data)), 201
    return jsonify({"ok": True, "version": data.get("version", 0), "added_ids": added_ids}), 201


_ISO_DATE_PREFIX = re.compile(r"^(\d{4}-\d{2}-\d{2})")


def _earliest_item_date(item: dict) -> str | None:
    """Return the earliest YYYY-MM-DD key among the item's tag values, or None."""
    earliest = None
    for t in item.get("tags", []):
        v = t.get("value")
        if not isinstance(v, str):
            continue
        m = _ISO_DATE_PREFIX.match(v)
        if not m:
            continue
        k = m.group(1)
        if earliest is None or k < earliest:
            earliest = k
    return earliest


@app.get("/api/upcoming")
@_require_auth
def get_upcoming():
    """Cross-list snapshot of not-done items with a date-valued tag
    whose earliest date falls within [today - past, today + future].

    Query params: today=YYYY-MM-DD (client's local today), future (int, days),
    past ("all" or int, days). Returns sorted items with ancestor chains
    and per-list tag definitions.
    """
    user = _current_user()
    from datetime import date as _date

    today_str = request.args.get("today", "")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", today_str):
        return jsonify({"error": "invalid today"}), 400
    today_date = _date.fromisoformat(today_str)

    try:
        future_days = int(request.args.get("future", "7"))
    except ValueError:
        future_days = 7
    future_days = max(0, min(future_days, 3650))
    future_cutoff = (today_date + timedelta(days=future_days)).isoformat()

    past_arg = request.args.get("past", "7")
    if past_arg == "all":
        past_cutoff = None
    else:
        try:
            past_days = int(past_arg)
        except ValueError:
            past_days = 7
        past_days = max(0, min(past_days, 3650))
        past_cutoff = (today_date - timedelta(days=past_days)).isoformat()

    lists_meta: dict[str, dict] = {}
    results = []
    for path in sorted(DATA_DIR.glob("*.json")):
        if path.name == "users.json":
            continue
        try:
            data = _read_data_file(path)
            _migrate_list_fields(data)
            _ensure_tags(data)
        except (ValueError, KeyError, OSError):
            continue
        if not _can_access(data, user):
            continue

        list_id = data["id"]
        items = data.get("items", [])
        any_match = False

        for idx, item in enumerate(items):
            if item.get("done"):
                continue
            date_key = _earliest_item_date(item)
            if date_key is None:
                continue
            if date_key > future_cutoff:
                continue
            if past_cutoff is not None and date_key < past_cutoff:
                continue
            depth = item.get("depth", 0)
            ancestors = []
            target_depth = depth
            for j in range(idx - 1, -1, -1):
                if target_depth == 0:
                    break
                jd = items[j].get("depth", 0)
                if jd < target_depth:
                    ancestors.append({
                        "text": items[j].get("text", ""),
                        "depth": jd,
                    })
                    target_depth = jd
            ancestors.reverse()

            results.append({
                "list_id": list_id,
                "item": {
                    "id": item.get("id"),
                    "text": item.get("text", ""),
                    "depth": depth,
                    "tags": item.get("tags", []),
                },
                "ancestors": ancestors,
                "sort_date": date_key,
            })
            any_match = True

        if any_match:
            lists_meta[list_id] = {
                "name": data.get("name", ""),
                "tags": data.get("tags", []),
            }

    results.sort(key=lambda r: r["sort_date"])
    return jsonify({
        "today": today_str,
        "lists": lists_meta,
        "items": results,
    })


# ---------------------------------------------------------------------------
# Calendar subscription (.ics feed)
# ---------------------------------------------------------------------------

def _ics_escape(s: str) -> str:
    """Escape text per RFC 5545 §3.3.11."""
    return (
        s.replace("\\", "\\\\")
         .replace(";", "\\;")
         .replace(",", "\\,")
         .replace("\n", "\\n")
         .replace("\r", "")
    )


def _ics_fold(line: str) -> str:
    """Fold a line at 75 octets per RFC 5545 §3.1."""
    if len(line) <= 75:
        return line
    out = [line[:75]]
    i = 75
    while i < len(line):
        out.append(" " + line[i:i + 74])
        i += 74
    return "\r\n".join(out)


def _find_user_by_calendar_token(token: str) -> dict | None:
    if not token or len(token) > 200:
        return None
    for u in _load_users():
        if u.get("calendar_token") == token:
            return u
    return None


def _collect_calendar_events(user: dict, list_filter_id: str | None) -> list[dict]:
    """Collect top-level calendar events. If a descendant shares the same
    (tag, date) pair as any ancestor, it is collapsed into the top-most such
    ancestor's event rather than emitted separately — so an aligned hierarchy
    becomes one calendar event with the children listed in the description.

    Returns a list of dicts with keys:
        list_name, list_id, item_id, item_text, tag_def, date_iso, children
    where children is a list of {text, relative_depth} for collapsed descendants.
    """
    events: list[dict] = []
    for path in sorted(DATA_DIR.glob("*.json")):
        if path.name == "users.json":
            continue
        try:
            data = _read_data_file(path)
            _migrate_list_fields(data)
            _ensure_tags(data)
        except (ValueError, KeyError, OSError):
            continue
        if not _can_access(data, user):
            continue
        if list_filter_id is not None and data.get("id") != list_filter_id:
            continue

        tags_by_id = {t["id"]: t for t in data.get("tags", [])}
        list_name = data.get("name", "")
        list_id = data.get("id", "")
        items = data.get("items", [])

        # Pre-compute the date-valued (tag_id, date) pairs per item.
        # Done items contribute nothing, so they can't "swallow" descendants.
        item_pairs: list[set[tuple[str, str]]] = []
        for item in items:
            pairs: set[tuple[str, str]] = set()
            if not item.get("done"):
                for tag_ref in item.get("tags", []):
                    val = tag_ref.get("value")
                    if not isinstance(val, str):
                        continue
                    m = _ISO_DATE_PREFIX.match(val)
                    if not m:
                        continue
                    tid = tag_ref.get("id")
                    if tid in tags_by_id:
                        pairs.add((tid, m.group(1)))
            item_pairs.append(pairs)

        # (top_idx, tag_id, date_iso) -> event dict
        key_to_event: dict[tuple[int, str, str], dict] = {}

        for idx, item in enumerate(items):
            if not item_pairs[idx]:
                continue
            depth = item.get("depth", 0)
            for tag_id, date_iso in item_pairs[idx]:
                # Walk ancestor chain (backward, strictly-decreasing depth);
                # top_idx ends up at the top-most ancestor with the same pair,
                # or stays at idx if no ancestor matches.
                top_idx = idx
                cur_depth = depth
                for j in range(idx - 1, -1, -1):
                    if cur_depth == 0:
                        break
                    jd = items[j].get("depth", 0)
                    if jd < cur_depth:
                        if (tag_id, date_iso) in item_pairs[j]:
                            top_idx = j
                        cur_depth = jd

                if top_idx == idx:
                    ev = {
                        "list_name": list_name,
                        "list_id": list_id,
                        "item_id": item.get("id"),
                        "item_text": item.get("text", ""),
                        "tag_def": tags_by_id[tag_id],
                        "date_iso": date_iso,
                        "children": [],
                    }
                    events.append(ev)
                    key_to_event[(idx, tag_id, date_iso)] = ev
                else:
                    ev = key_to_event.get((top_idx, tag_id, date_iso))
                    if ev is not None:
                        ev["children"].append({
                            "text": item.get("text", ""),
                            "relative_depth": depth - items[top_idx].get("depth", 0),
                        })

    return events


def _build_calendar_ics(user: dict, list_filter_id: str | None, cal_name: str, cal_desc: str, base_url: str) -> str:
    from datetime import date as _date
    dtstamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Klaar//Klaar Todo//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        _ics_fold(f"X-WR-CALNAME:{_ics_escape(cal_name)}"),
        _ics_fold(f"X-WR-CALDESC:{_ics_escape(cal_desc)}"),
    ]
    for ev in _collect_calendar_events(user, list_filter_id):
        ymd = ev["date_iso"].replace("-", "")
        end_ymd = (_date.fromisoformat(ev["date_iso"]) + timedelta(days=1)).isoformat().replace("-", "")
        tag_name = ev["tag_def"].get("name", "")
        summary = f"{ev['item_text']} ({tag_name})" if tag_name else ev["item_text"]
        uid = f"klaar-{ev['item_id']}-{ev['tag_def'].get('id')}@klaar"
        deep_link = f"{base_url}#list={ev['list_id']}&item={ev['item_id']}"

        desc_parts = [f"Klaar list: {ev['list_name']}"]
        if ev["children"]:
            desc_parts.append("")
            desc_parts.append("Includes:")
            for c in ev["children"]:
                indent = "  " * c["relative_depth"]
                desc_parts.append(f"{indent}- {c['text']}")
        # Repeat the deep link in the description body. The separate URL
        # property above is ignored by Google Calendar's web UI; putting the
        # URL in the description text lets Google auto-link it so the event
        # actually becomes clickable from Google Calendar.
        desc_parts.append("")
        desc_parts.append(f"Open in Klaar: {deep_link}")
        description = "\n".join(desc_parts)

        lines.extend([
            "BEGIN:VEVENT",
            _ics_fold(f"UID:{uid}"),
            f"DTSTAMP:{dtstamp}",
            f"DTSTART;VALUE=DATE:{ymd}",
            f"DTEND;VALUE=DATE:{end_ymd}",
            _ics_fold(f"SUMMARY:{_ics_escape(summary)}"),
            _ics_fold(f"DESCRIPTION:{_ics_escape(description)}"),
            _ics_fold(f"URL:{deep_link}"),
            "END:VEVENT",
        ])
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


def _ics_base_url() -> str:
    """Base URL for ICS event deep links. Honors X-Forwarded-Proto so that
    a reverse proxy terminating HTTPS doesn't bake http:// links into feeds."""
    proto = request.headers.get("X-Forwarded-Proto", "").strip().lower()
    host = request.headers.get("X-Forwarded-Host") or request.host
    if proto in ("http", "https"):
        return f"{proto}://{host}/"
    return request.host_url


@app.get("/calendar/<token>.ics")
def calendar_feed_all(token):
    user = _find_user_by_calendar_token(token)
    if not user:
        return "Not found", 404
    label = user.get("display_name") or user.get("username", "")
    body = _build_calendar_ics(
        user,
        None,
        cal_name=f"Klaar ({label})" if label else "Klaar",
        cal_desc="All dated Klaar items",
        base_url=_ics_base_url(),
    )
    return body, 200, {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": 'inline; filename="klaar.ics"',
        "Cache-Control": "no-cache, private",
    }


@app.get("/calendar/<token>/<list_id>.ics")
def calendar_feed_list(token, list_id):
    user = _find_user_by_calendar_token(token)
    if not user:
        return "Not found", 404
    data = _load_list(list_id)
    if not data or not _can_access(data, user):
        return "Not found", 404
    list_name = data.get("name", "List")
    body = _build_calendar_ics(
        user,
        list_id,
        cal_name=f"Klaar: {list_name}",
        cal_desc=f"Dated items from {list_name}",
        base_url=_ics_base_url(),
    )
    safe_name = re.sub(r"[^a-zA-Z0-9_-]", "_", list_name)[:40] or "list"
    return body, 200, {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": f'inline; filename="klaar-{safe_name}.ics"',
        "Cache-Control": "no-cache, private",
    }


@app.get("/api/me/calendar-token")
@_require_auth
def get_calendar_token():
    user = _current_user()
    users = _load_users()
    u = next((x for x in users if x["id"] == user["id"]), None)
    if u is None:
        return jsonify({"error": "user not found"}), 404
    if not u.get("calendar_token"):
        u["calendar_token"] = secrets.token_urlsafe(32)
        _save_users(users)
    return jsonify({"token": u["calendar_token"]})


@app.post("/api/me/calendar-token/regenerate")
@_require_auth
def regenerate_calendar_token():
    user = _current_user()
    users = _load_users()
    u = next((x for x in users if x["id"] == user["id"]), None)
    if u is None:
        return jsonify({"error": "user not found"}), 404
    u["calendar_token"] = secrets.token_urlsafe(32)
    _save_users(users)
    return jsonify({"token": u["calendar_token"]})


# ---------------------------------------------------------------------------
# List API tokens (per-list, for granting AI / external write access)
# ---------------------------------------------------------------------------

def _api_token_info(data: dict) -> dict:
    return {
        "list_id": data["id"],
        "list_name": data.get("name", ""),
        "token": data.get("api_token"),
        "created_at": data.get("api_token_created_at"),
        "last_used_at": data.get("api_token_last_used_at"),
    }


@app.get("/api/lists/<list_id>/api-token")
@_require_auth
def get_list_api_token(list_id: str):
    """Owner-only: fetch the current API token for a list (or null)."""
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if not _is_owner(data, user):
        return jsonify({"error": "forbidden"}), 403
    return jsonify(_api_token_info(data))


@app.post("/api/lists/<list_id>/api-token")
@_require_auth
def create_list_api_token(list_id: str):
    """Owner-only: create or rotate the API token for a list."""
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if not _is_owner(data, user):
        return jsonify({"error": "forbidden"}), 403
    data["api_token"] = secrets.token_urlsafe(32)
    data["api_token_created_at"] = _now()
    data["api_token_last_used_at"] = None
    _save_list(data)
    return jsonify(_api_token_info(data))


@app.delete("/api/lists/<list_id>/api-token")
@_require_auth
def revoke_list_api_token(list_id: str):
    """Owner-only: clear the API token for a list."""
    data = _load_list(list_id)
    if data is None:
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    if not _is_owner(data, user):
        return jsonify({"error": "forbidden"}), 403
    data["api_token"] = None
    data["api_token_created_at"] = None
    data["api_token_last_used_at"] = None
    _save_list(data)
    return "", 204


@app.get("/api/me/api-tokens")
@_require_auth
def list_my_api_tokens():
    """Return all lists the current user owns that have an active API
    token, plus created/last-used timestamps. Used by the user page to
    surface zombie tokens for review."""
    user = _current_user()
    out = []
    for path in sorted(DATA_DIR.glob("*.json")):
        if path.name == "users.json":
            continue
        try:
            data = _read_data_file(path)
            _migrate_list_fields(data)
        except (ValueError, KeyError, OSError):
            continue
        if not data.get("api_token"):
            continue
        if not _is_owner(data, user):
            continue
        info = _api_token_info(data)
        info.pop("token", None)  # don't leak token value via the list endpoint
        out.append(info)
    return jsonify({"tokens": out})


# ---------------------------------------------------------------------------
# Backups (browse + restore)
# ---------------------------------------------------------------------------

def _backup_path_for(date: str) -> Path | None:
    """Return the archive path for a `YYYY-MM-DD` date, or None if the date
    string is malformed (defensive against path traversal)."""
    if not _BACKUP_NAME_RE.match(date + ".tar.gz"):
        return None
    return BACKUP_DIR / f"{date}.tar.gz"


def _user_can_browse_in_backup(data: dict, user: dict) -> bool:
    """Whether `user` may see this backed-up list in the browse listing.
    Admins see everything (for triage); regular users see their own and
    legacy un-owned lists."""
    if user.get("admin"):
        return True
    owner = data.get("owner")
    return owner is None or owner == user["id"]


def _user_can_restore(data: dict, user: dict) -> bool:
    """Whether `user` may actually restore this list. Admins do NOT get to
    restore other users' lists — restoration always lands in the caller's
    account, so allowing admin cross-restore would silently transfer
    ownership of someone else's data."""
    owner = data.get("owner")
    return owner is None or owner == user["id"]


@app.get("/api/me/backups")
@_require_auth
def list_backups():
    """Return available backups (date + size), most recent first."""
    BACKUP_DIR.mkdir(exist_ok=True)
    out = []
    for path in sorted(BACKUP_DIR.glob("*.tar.gz"), reverse=True):
        m = _BACKUP_NAME_RE.match(path.name)
        if not m:
            continue
        try:
            size = path.stat().st_size
        except OSError:
            continue
        out.append({"date": m.group(1), "size": size})
    return jsonify({"backups": out})


@app.get("/api/me/backups/<date>/lists")
@_require_auth
def browse_backup(date: str):
    """List backed-up lists visible to the user, with item counts, the
    owner's display name, and a flag for whether each list still exists.
    Regular users see only their own (and legacy un-owned) lists; admins
    see everyone's, for triage."""
    path = _backup_path_for(date)
    if path is None or not path.exists():
        return jsonify({"error": "not found"}), 404
    user = _current_user()
    users_by_id = {u["id"]: u for u in _load_users()}

    def _owner_label(owner_id):
        if owner_id is None:
            return "(unowned)"
        u = users_by_id.get(owner_id)
        if not u:
            return "(unknown user)"
        return u.get("display_name") or u.get("username") or "(unknown user)"

    current_ids = {p.stem for p in DATA_DIR.glob("*.json") if p.name != "users.json"}
    out = []
    try:
        with tarfile.open(path, "r:gz") as tar:
            for member in tar.getmembers():
                # Be paranoid about archive contents — only accept the same
                # flat *.json filenames we wrote, no paths or symlinks.
                if not member.isfile():
                    continue
                if "/" in member.name or member.name == "users.json":
                    continue
                if not member.name.endswith(".json"):
                    continue
                f = tar.extractfile(member)
                if f is None:
                    continue
                try:
                    data = json.loads(_maybe_decrypt(f.read()).decode("utf-8"))
                except (ValueError, OSError):
                    continue
                if not _user_can_browse_in_backup(data, user):
                    continue
                owner_id = data.get("owner")
                lid = data.get("id")
                out.append({
                    "id": lid,
                    "name": data.get("name", "(unnamed)"),
                    "item_count": len(data.get("items", [])),
                    "tag_count": len(data.get("tags", [])),
                    "still_exists": lid in current_ids,
                    "is_mine": owner_id is None or owner_id == user["id"],
                    "owner_name": _owner_label(owner_id),
                    "can_restore": _user_can_restore(data, user),
                })
    except (tarfile.TarError, OSError) as e:
        return jsonify({"error": f"could not read backup: {e}"}), 500
    # Sort: mine first, then by owner name, then list name.
    out.sort(key=lambda x: (not x["is_mine"], x["owner_name"].lower(), x["name"].lower()))
    return jsonify({"lists": out})


@app.post("/api/me/backups/<date>/restore")
@_require_auth
def restore_from_backup(date: str):
    """Restore one list from a backup as a brand-new list.

    Always non-destructive: assigns a fresh ID, suffixes the name with the
    backup date, strips API token + sharing, and saves. Never overwrites or
    merges into anything currently live."""
    path = _backup_path_for(date)
    if path is None or not path.exists():
        return jsonify({"error": "backup not found"}), 404
    user = _current_user()
    body = _body()
    list_id = body.get("list_id", "")
    if not _valid_id(list_id):
        return jsonify({"error": "invalid list id"}), 400

    target = None
    try:
        with tarfile.open(path, "r:gz") as tar:
            for member in tar.getmembers():
                if not member.isfile():
                    continue
                if member.name != f"{list_id}.json":
                    continue
                f = tar.extractfile(member)
                if f is None:
                    break
                try:
                    target = json.loads(_maybe_decrypt(f.read()).decode("utf-8"))
                except (ValueError, OSError):
                    pass
                break
    except (tarfile.TarError, OSError) as e:
        return jsonify({"error": f"could not read backup: {e}"}), 500
    if target is None:
        return jsonify({"error": "list not in this backup"}), 404
    if not _user_can_restore(target, user):
        return jsonify({"error": "forbidden"}), 403

    new_id = uuid.uuid4().hex[:12]
    target["id"] = new_id
    target["name"] = f"{target.get('name', 'Untitled')} (restored from {date})"
    target["created"] = _now()
    target["version"] = 0
    target["owner"] = user["id"]   # always own the restore, regardless of original ownership
    target["shared_with"] = []     # don't carry forward sharing
    target.pop("api_token", None)
    target.pop("api_token_created_at", None)
    target.pop("api_token_last_used_at", None)
    _migrate_list_fields(target)
    _ensure_tags(target)
    _save_list(target)
    return jsonify({"id": new_id, "name": target["name"]})


@app.get("/api/admin/backups/<date>/download")
@_require_auth
def download_backup(date: str):
    """Admin-only: download the raw archive. Restricted because archives
    contain other users' lists and password hashes."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    path = _backup_path_for(date)
    if path is None or not path.exists():
        return jsonify({"error": "not found"}), 404
    return send_from_directory(
        BACKUP_DIR.resolve(), f"{date}.tar.gz", as_attachment=True,
    )


# ---------------------------------------------------------------------------
# At-rest encryption management (admin-only)
# ---------------------------------------------------------------------------

def _encryption_counts() -> tuple[int, int]:
    """(encrypted_files, plaintext_files) among data/*.json."""
    enc = plain = 0
    for path in DATA_DIR.glob("*.json"):
        try:
            with open(path, "rb") as f:
                head = f.read(len(ENC_MAGIC))
        except OSError:
            continue
        if head == ENC_MAGIC:
            enc += 1
        else:
            plain += 1
    return enc, plain


def _key_b64_or_none():
    if not _key_present():
        return None
    try:
        return base64.b64encode(_enc_master_key()).decode("ascii")
    except Exception:
        return None  # present but unreadable (e.g. owned by another user)


@app.get("/api/admin/encryption")
@_require_auth
def encryption_status():
    """Admin-only: report encryption state and (for backup) the key value."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    enc, plain = _encryption_counts()
    key_present = _key_present()
    return jsonify({
        "key_present": key_present,
        "key_readable": _key_b64_or_none() is not None if key_present else False,
        "key_b64": _key_b64_or_none(),
        "key_path": str(_ENC_KEY_PATH),
        "encrypted_files": enc,
        "plaintext_files": plain,
    })


@app.post("/api/admin/encryption/encrypt-now")
@_require_auth
def encryption_encrypt_now():
    """Admin-only: enable encryption. Generates the key if absent (owned by the
    server's own user), then encrypts any plaintext data files in place.

    Safe to re-run: already-encrypted files are skipped (no double-encryption),
    and the key is never regenerated if one already exists."""
    user = _current_user()
    if not user.get("admin"):
        return jsonify({"error": "forbidden"}), 403
    key_created = not _key_present()
    try:
        _ensure_key_exists()
    except OSError as e:
        return jsonify({"error": f"could not create/read key: {e}"}), 500
    encrypted = _migrate_encrypt_at_rest()
    enc, plain = _encryption_counts()
    return jsonify({
        "key_created": key_created,
        "newly_encrypted": encrypted,
        "encrypted_files": enc,
        "plaintext_files": plain,
        "key_b64": _key_b64_or_none(),
        "key_path": str(_ENC_KEY_PATH),
    })


# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    if "--gen-key" in sys.argv:
        _gen_key_file()
    elif "--encrypt-existing" in sys.argv:
        _require_key_or_exit()
        n = _migrate_encrypt_at_rest()
        print(f"Encrypted {n} plaintext file(s) in {DATA_DIR}/.")
    else:
        _startup_encryption_check()
        app.run(debug=True, port=5000)
else:
    # Imported by gunicorn — verify encryption state at worker-boot time.
    _startup_encryption_check()
