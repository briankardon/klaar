"""Lists, items, tags, undo, sharing permissions, tokens, storage."""

import pytest

from conftest import PASSWORD, item_ids, outline, share


# --- items -----------------------------------------------------------------

def test_add_item_positions(admin, new_list):
    lid = new_list(("a", 0), ("b", 0))
    ids = item_ids(admin, lid)
    admin.post(f"/api/lists/{lid}/items", json={"text": "after a", "after_id": ids["a"]})
    admin.post(f"/api/lists/{lid}/items", json={"text": "before a", "before_id": ids["a"]})
    admin.post(f"/api/lists/{lid}/items", json={"text": "end", "depth": 99})
    assert outline(admin, lid) == [
        ("before a", 0), ("a", 0), ("after a", 0), ("b", 0), ("end", 20)]


def test_patch_item_and_done_timestamp(admin, new_list):
    lid = new_list(("a", 0))
    iid = item_ids(admin, lid)["a"]
    r = admin.patch(f"/api/lists/{lid}/items/{iid}", json={"text": "A!", "done": True, "depth": 2})
    it = r.get_json()
    assert (it["text"], it["done"], it["depth"]) == ("A!", True, 2)
    assert it["completed"]
    it = admin.patch(f"/api/lists/{lid}/items/{iid}", json={"done": False}).get_json()
    assert it["completed"] is None
    assert admin.patch(f"/api/lists/{lid}/items/000000", json={"done": True}).status_code == 404


def test_bulk_update_delete_and_reorder(admin, new_list):
    lid = new_list(("a", 0), ("b", 0), ("c", 0), ("d", 0))
    ids = item_ids(admin, lid)
    r = admin.patch(f"/api/lists/{lid}/items",
                    json={"updates": [{"id": ids["a"], "done": True}, {"id": ids["b"], "depth": 1}]})
    assert r.get_json()["updated"] == 2
    r = admin.post(f"/api/lists/{lid}/items/bulk-delete", json={"item_ids": [ids["c"]]})
    assert r.get_json()["deleted"] == 1
    assert outline(admin, lid) == [("a", 0), ("b", 1), ("d", 0)]

    # Move the a+b block (count=2) to the end.
    r = admin.post(f"/api/lists/{lid}/items/reorder", json={"item_id": ids["a"], "index": 1, "count": 2})
    assert r.status_code == 200
    assert outline(admin, lid) == [("d", 0), ("a", 0), ("b", 1)]


def test_move_items_between_lists_carries_tags(admin, new_list):
    src = new_list(("keep", 0), ("move me", 0), name="src")
    dst = new_list(("existing", 0), name="dst")
    tag = admin.post(f"/api/lists/{src}/tags", json={"name": "urgent"}).get_json()
    ids = item_ids(admin, src)
    admin.patch(f"/api/lists/{src}/items/{ids['move me']}", json={"tags": [{"id": tag["id"], "value": None}]})
    r = admin.post(f"/api/lists/{dst}/items/move-from",
                   json={"source_list_id": src, "item_ids": [ids["move me"]], "index": 0})
    assert r.status_code == 200
    assert outline(admin, src) == [("keep", 0)]
    assert outline(admin, dst) == [("move me", 0), ("existing", 0)]
    assert [t["name"] for t in admin.get(f"/api/lists/{dst}").get_json()["tags"]] == ["urgent"]


def test_gather_merges_children_of_same_named_siblings(admin, new_list):
    lid = new_list(("Fruit", 0), ("apple", 1), ("Veg", 0), ("fruit", 0), ("pear", 1))
    target = item_ids(admin, lid)["Fruit"]
    r = admin.post(f"/api/lists/{lid}/items/gather", json={"item_id": target})
    assert r.get_json()["removed"] == 1
    assert outline(admin, lid) == [("Fruit", 0), ("apple", 1), ("pear", 1), ("Veg", 0)]


def test_bulk_add_drops_unknown_tags(admin, new_list):
    lid = new_list()
    tag = admin.post(f"/api/lists/{lid}/tags", json={"name": "due"}).get_json()
    admin.post(f"/api/lists/{lid}/items/bulk-add", json={"items": [
        {"text": "x", "tags": [{"id": tag["id"], "value": "2026-01-01"}, {"id": "deadbeef"}]}]})
    items = admin.get(f"/api/lists/{lid}").get_json()["items"]
    assert items[0]["tags"] == [{"id": tag["id"], "value": "2026-01-01"}]


# --- tags & undo -----------------------------------------------------------

def test_deleting_a_tag_strips_it_from_items(admin, new_list):
    lid = new_list(("a", 0))
    tag = admin.post(f"/api/lists/{lid}/tags", json={"name": "t"}).get_json()
    iid = item_ids(admin, lid)["a"]
    admin.patch(f"/api/lists/{lid}/items/{iid}", json={"tags": [{"id": tag["id"], "value": "v"}]})
    assert admin.delete(f"/api/lists/{lid}/tags/{tag['id']}").status_code == 204
    data = admin.get(f"/api/lists/{lid}").get_json()
    assert data["tags"] == [] and data["items"][0]["tags"] == []


def test_undo_redo(admin, new_list):
    lid = new_list(("a", 0), ("b", 0))
    iid = item_ids(admin, lid)["b"]
    admin.delete(f"/api/lists/{lid}/items/{iid}")
    assert outline(admin, lid) == [("a", 0)]
    assert admin.post(f"/api/lists/{lid}/undo").status_code == 200
    assert outline(admin, lid) == [("a", 0), ("b", 0)]
    assert admin.post(f"/api/lists/{lid}/redo").status_code == 200
    assert outline(admin, lid) == [("a", 0)]
    assert admin.post(f"/api/lists/{lid}/redo").status_code == 400


def test_version_bumps_on_every_write(admin, new_list):
    lid = new_list(("a", 0))
    v1 = admin.get(f"/api/lists/{lid}/version").get_json()["version"]
    admin.post(f"/api/lists/{lid}/items", json={"text": "b"})
    assert admin.get(f"/api/lists/{lid}/version").get_json()["version"] == v1 + 1


# --- sharing & permissions -------------------------------------------------

def test_unshared_list_is_invisible(admin, bob, new_list):
    lid = new_list(("secret", 0))
    assert bob.get(f"/api/lists/{lid}").status_code == 404
    assert bob.get("/api/lists").get_json() == []
    assert bob.post(f"/api/lists/{lid}/items", json={"text": "x"}).status_code == 403
    assert bob.delete(f"/api/lists/{lid}").status_code == 403


@pytest.mark.parametrize("perm,can_check,can_edit", [
    ("view", False, False),
    ("check", True, False),
    ("edit", True, True),
])
def test_permission_levels(admin, bob, new_list, perm, can_check, can_edit):
    lid = new_list(("a", 0))
    iid = item_ids(admin, lid)["a"]
    share(admin, lid, bob, perm)

    assert bob.get(f"/api/lists/{lid}").status_code == 200
    ok = lambda r: r.status_code < 300  # noqa: E731
    assert ok(bob.patch(f"/api/lists/{lid}/items/{iid}", json={"done": True})) is can_check
    assert ok(bob.patch(f"/api/lists/{lid}/items", json={"updates": [{"id": iid, "done": False}]})) is can_check
    assert ok(bob.patch(f"/api/lists/{lid}/items/{iid}", json={"text": "hax"})) is can_edit
    assert ok(bob.post(f"/api/lists/{lid}/items", json={"text": "new"})) is can_edit
    assert ok(bob.post(f"/api/lists/{lid}/tags", json={"name": "t"})) is can_edit
    assert ok(bob.post(f"/api/lists/{lid}/undo")) is can_edit
    # Never: re-share, delete the list, touch its API token.
    bob.patch(f"/api/lists/{lid}", json={"shared_with": []})
    assert bob.get(f"/api/lists/{lid}").status_code == 200
    assert bob.delete(f"/api/lists/{lid}").status_code == 403
    assert bob.get(f"/api/lists/{lid}/api-token").status_code == 403
    assert bob.post(f"/api/lists/{lid}/api-token").status_code == 403
    assert bob.delete(f"/api/lists/{lid}/api-token").status_code == 403


@pytest.mark.parametrize("bad", [
    "nope",
    ["x"],
    [{"user_id": "../../etc", "permission": "edit"}],
    [{"user_id": "abc123", "permission": "owner"}],
    [{"user_id": "abc123", "permission": ["edit"]}],
    [{"permission": "edit"}],
])
def test_malformed_shared_with_is_rejected(admin, bob, new_list, bad):
    lid = new_list()
    assert admin.patch(f"/api/lists/{lid}", json={"shared_with": bad}).status_code == 400
    # ...and never breaks list enumeration for other users.
    assert bob.get("/api/lists").status_code == 200


def test_legacy_permission_names_are_normalised(admin, bob, new_list):
    lid = new_list()
    share(admin, lid, bob, "write")
    assert admin.get(f"/api/lists/{lid}").get_json()["shared_with"][0]["permission"] == "edit"


def test_leave_list(admin, bob, new_list):
    lid = new_list()
    share(admin, lid, bob, "edit")
    assert bob.post(f"/api/lists/{lid}/leave").status_code == 200
    assert bob.get(f"/api/lists/{lid}").status_code == 404
    assert admin.post(f"/api/lists/{lid}/leave").status_code == 400


# --- list API tokens -------------------------------------------------------

def test_api_token_grants_access_to_one_list_only(admin, anon, new_list):
    lid = new_list(("a", 0))
    other = new_list(("b", 0), name="other")
    token = admin.post(f"/api/lists/{lid}/api-token").get_json()["token"]
    auth = {"Authorization": f"Bearer {token}"}

    data = anon.get(f"/api/lists/{lid}", headers=auth).get_json()
    assert "api_token" not in data and data["items"][0]["text"] == "a"
    assert anon.post(f"/api/lists/{lid}/items", json={"text": "via token"}, headers=auth).status_code == 201
    assert anon.get(f"/api/lists/{other}", headers=auth).status_code == 401
    assert anon.post(f"/api/lists/{other}/items", json={"text": "x"}, headers=auth).status_code == 401
    assert anon.get(f"/api/lists/{lid}", headers={"Authorization": "Bearer wrong"}).status_code == 401

    assert admin.delete(f"/api/lists/{lid}/api-token").status_code == 204
    assert anon.get(f"/api/lists/{lid}", headers=auth).status_code == 401


def test_token_never_appears_in_list_payloads(admin, new_list):
    lid = new_list()
    token = admin.post(f"/api/lists/{lid}/api-token").get_json()["token"]
    assert token not in admin.get(f"/api/lists/{lid}").get_data(as_text=True)
    assert token not in admin.get("/api/me/api-tokens").get_data(as_text=True)


# --- calendar --------------------------------------------------------------

def test_calendar_feed_lists_dated_open_items(admin, anon, new_list):
    lid = new_list(("Dentist", 0), ("Done thing", 0), ("No date", 0))
    tag = admin.post(f"/api/lists/{lid}/tags", json={"name": "due"}).get_json()
    ids = item_ids(admin, lid)
    for name in ("Dentist", "Done thing"):
        admin.patch(f"/api/lists/{lid}/items/{ids[name]}",
                    json={"tags": [{"id": tag["id"], "value": "2026-03-04"}]})
    admin.patch(f"/api/lists/{lid}/items/{ids['Done thing']}", json={"done": True})

    token = admin.get("/api/me/calendar-token").get_json()["token"]
    r = anon.get(f"/calendar/{token}.ics")
    body = r.get_data(as_text=True)
    assert r.status_code == 200 and "BEGIN:VCALENDAR" in body
    assert "SUMMARY:Dentist (due)" in body and "DTSTART;VALUE=DATE:20260304" in body
    assert "Done thing" not in body and "No date" not in body
    assert anon.get("/calendar/not-a-real-token.ics").status_code == 404


# --- storage ---------------------------------------------------------------

def test_encryption_at_rest_roundtrip(srv, admin, new_list):
    lid = new_list(("plaintext marker", 0))
    path = srv.DATA_DIR / f"{lid}.json"
    assert b"plaintext marker" in path.read_bytes()

    r = admin.post("/api/admin/encryption/encrypt-now").get_json()
    assert r["key_created"] is True and r["plaintext_files"] == 0
    raw = path.read_bytes()
    assert raw.startswith(srv.ENC_MAGIC) and b"plaintext marker" not in raw
    assert not (srv.DATA_DIR / "users.json").read_bytes().startswith(b"[")

    # Everything still works through the API, and new writes stay encrypted.
    assert outline(admin, lid) == [("plaintext marker", 0)]
    admin.post(f"/api/lists/{lid}/items", json={"text": "second marker"})
    assert b"second marker" not in path.read_bytes()
    assert srv.app.test_client().post(
        "/api/login", json={"username": "alice", "password": PASSWORD}).status_code == 200


def test_tampered_ciphertext_is_rejected(srv, admin, new_list):
    lid = new_list(("a", 0))
    admin.post("/api/admin/encryption/encrypt-now")
    path = srv.DATA_DIR / f"{lid}.json"
    raw = bytearray(path.read_bytes())
    raw[-1] ^= 0x01
    with pytest.raises(ValueError):
        srv._decrypt_bytes(bytes(raw))


def test_backup_restore_creates_a_private_copy(srv, admin, bob, new_list):
    lid = new_list(("precious", 0))
    share(admin, lid, bob, "edit")
    admin.post(f"/api/lists/{lid}/api-token")
    # Force today's backup to be (re)taken now that the list exists.
    for p in srv.BACKUP_DIR.glob("*.tar.gz"):
        p.unlink()
    srv._last_backup_check_day = ""
    date = admin.get("/api/me/backups").get_json()["backups"][0]["date"]

    listed = admin.get(f"/api/me/backups/{date}/lists").get_json()["lists"]
    assert [l["name"] for l in listed] == ["Groceries"]
    assert bob.get(f"/api/me/backups/{date}/lists").get_json()["lists"] == []
    assert bob.post(f"/api/me/backups/{date}/restore", json={"list_id": lid}).status_code == 403

    admin.delete(f"/api/lists/{lid}")
    new_id = admin.post(f"/api/me/backups/{date}/restore", json={"list_id": lid}).get_json()["id"]
    assert new_id != lid
    restored = admin.get(f"/api/lists/{new_id}").get_json()
    assert restored["items"][0]["text"] == "precious" and restored["shared_with"] == []
    assert admin.get(f"/api/lists/{new_id}/api-token").get_json()["token"] is None
    assert bob.get(f"/api/admin/backups/{date}/download").status_code == 403
