"""Shared fixtures for the Klaar API tests.

server.py resolves its data directory relative to the working directory at
import time (and creates it), so we chdir into a scratch directory *before*
importing it — the real ./data is never touched. Each test then gets its own
fresh data directory and clean in-memory state.
"""

import os
import sys
import tempfile
from pathlib import Path

import pytest

_REPO = Path(__file__).resolve().parent.parent
_IMPORT_DIR = tempfile.mkdtemp(prefix="klaar-test-import-")
os.environ.pop("KLAAR_ENC_KEY_FILE", None)
os.chdir(_IMPORT_DIR)
sys.path.insert(0, str(_REPO))

import server  # noqa: E402

PASSWORD = "correct-horse-battery"


@pytest.fixture
def srv(tmp_path, monkeypatch):
    """The server module, pointed at an empty per-test data directory."""
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setattr(server, "DATA_DIR", data)
    monkeypatch.setattr(server, "USERS_FILE", data / "users.json")
    monkeypatch.setattr(server, "BACKUP_DIR", data / "backups")
    monkeypatch.setattr(server, "_ENC_KEY_PATH", tmp_path / ".klaar_enc_key")
    monkeypatch.setattr(server, "_enc_key_cache", None)
    monkeypatch.setattr(server, "_last_backup_check_day", "")
    server._undo_stacks.clear()
    server._redo_stacks.clear()
    server._login_failures.clear()
    server.app.config["TESTING"] = True
    return server


@pytest.fixture
def anon(srv):
    """A client with no session."""
    return srv.app.test_client()


@pytest.fixture
def admin(srv):
    """A logged-in client for the first (admin) user, 'alice'."""
    c = srv.app.test_client()
    r = c.post("/api/setup", json={"username": "alice", "password": PASSWORD})
    assert r.status_code == 201
    return c


@pytest.fixture
def make_user(srv, admin):
    """Factory: create a non-admin user and return a logged-in client for it."""
    def _make(username):
        r = admin.post("/api/users", json={"username": username, "password": PASSWORD})
        assert r.status_code == 201, r.get_json()
        c = srv.app.test_client()
        r = c.post("/api/login", json={"username": username, "password": PASSWORD})
        assert r.status_code == 200
        c.user_id = c.get("/api/me").get_json()["id"]
        return c
    return _make


@pytest.fixture
def bob(make_user):
    return make_user("bob")


@pytest.fixture
def new_list(admin):
    """Factory: create a list owned by alice, optionally seeded with items
    given as (text, depth) pairs. Returns the list id."""
    def _new(*items, name="Groceries"):
        lid = admin.post("/api/lists", json={"name": name}).get_json()["id"]
        if items:
            r = admin.post(f"/api/lists/{lid}/items/bulk-add",
                           json={"items": [{"text": t, "depth": d} for t, d in items]})
            assert r.status_code == 201
        return lid
    return _new


def outline(client, list_id):
    """The list's items as [(text, depth), ...] — handy for order assertions."""
    data = client.get(f"/api/lists/{list_id}").get_json()
    return [(it["text"], it["depth"]) for it in data["items"]]


def item_ids(client, list_id):
    data = client.get(f"/api/lists/{list_id}").get_json()
    return {it["text"]: it["id"] for it in data["items"]}


def share(owner, list_id, user_client, permission):
    r = owner.patch(f"/api/lists/{list_id}",
                    json={"shared_with": [{"user_id": user_client.user_id, "permission": permission}]})
    assert r.status_code == 200, r.get_json()
