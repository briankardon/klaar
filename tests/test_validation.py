"""Malformed input is a 400 with a JSON error — never a 500, never persisted."""

import pytest

from conftest import PASSWORD, item_ids, outline


@pytest.fixture
def lid(new_list):
    return new_list(("a", 0), ("b", 0))


def _assert_400(r):
    assert r.status_code == 400, (r.status_code, r.get_data(as_text=True))
    assert "error" in r.get_json()


@pytest.mark.parametrize("raw", [b"", b"not json", b"[1, 2]", b'"text"', b"null"])
def test_body_must_be_a_json_object(admin, lid, raw):
    _assert_400(admin.post(f"/api/lists/{lid}/items", data=raw, content_type="application/json"))
    _assert_400(admin.post("/api/login", data=raw, content_type="application/json"))


def test_body_accepted_without_json_content_type(admin, lid):
    # API-token clients (curl -d ...) often don't send application/json.
    r = admin.post(f"/api/lists/{lid}/items", data=b'{"text": "ok"}', content_type="text/plain")
    assert r.status_code == 201


@pytest.mark.parametrize("body", [
    {"text": 5},
    {"text": "x", "depth": "deep"},
    {"text": "x", "depth": 1.5},
    {"text": "x", "tags": "urgent"},
    {"text": "x", "tags": [{"value": "no id"}]},
    {"text": "x", "tags": [{"id": "abc", "value": {"nested": 1}}]},
    {"text": "x", "tags": [42]},
])
def test_add_item_rejects_bad_fields(admin, lid, body):
    _assert_400(admin.post(f"/api/lists/{lid}/items", json=body))
    assert outline(admin, lid) == [("a", 0), ("b", 0)]


def test_patch_item_rejects_bad_fields_and_changes_nothing(admin, lid):
    iid = item_ids(admin, lid)["a"]
    for body in ({"text": ["x"]}, {"depth": None}, {"tags": {"id": "x"}}, {"text": "new", "depth": "x"}):
        _assert_400(admin.patch(f"/api/lists/{lid}/items/{iid}", json=body))
    assert outline(admin, lid) == [("a", 0), ("b", 0)]


def test_item_tags_are_normalised(admin, lid):
    iid = item_ids(admin, lid)["a"]
    r = admin.patch(f"/api/lists/{lid}/items/{iid}",
                    json={"tags": ["legacy", {"id": "t1", "value": 3, "junk": True}, {"id": "t2"}]})
    assert r.get_json()["tags"] == [
        {"id": "legacy", "value": None}, {"id": "t1", "value": 3}, {"id": "t2", "value": None}]


def test_bulk_endpoints_reject_bad_shapes(admin, lid):
    ids = item_ids(admin, lid)
    _assert_400(admin.patch(f"/api/lists/{lid}/items", json={"updates": "all"}))
    _assert_400(admin.patch(f"/api/lists/{lid}/items", json={"updates": ["x"]}))
    # A bad update anywhere aborts the whole batch.
    _assert_400(admin.patch(f"/api/lists/{lid}/items", json={"updates": [
        {"id": ids["a"], "text": "changed"}, {"id": ids["b"], "depth": "x"}]}))
    assert outline(admin, lid) == [("a", 0), ("b", 0)]
    _assert_400(admin.post(f"/api/lists/{lid}/items/bulk-delete", json={"item_ids": [{"a": 1}]}))
    _assert_400(admin.post(f"/api/lists/{lid}/items/bulk-add", json={"items": ["x"]}))
    _assert_400(admin.post(f"/api/lists/{lid}/items/bulk-add", json={"items": [{"text": "x", "depth": "1"}]}))
    _assert_400(admin.post(f"/api/lists/{lid}/items/reorder", json={"item_id": ids["a"], "index": "0"}))
    _assert_400(admin.post(f"/api/lists/{lid}/items/reorder", json={"order": "abc"}))
    _assert_400(admin.post(f"/api/lists/{lid}/items/move-from", json={"source_list_id": lid, "index": None}))
    assert admin.post(f"/api/lists/{lid}/items/move-from",
                      json={"source_list_id": None, "item_ids": []}).status_code == 404


def test_reorder_never_drops_items_missing_from_order(admin, lid):
    """A client reordering from a stale copy must not delete what it hasn't seen."""
    ids = item_ids(admin, lid)
    admin.post(f"/api/lists/{lid}/items", json={"text": "added by someone else"})
    r = admin.post(f"/api/lists/{lid}/items/reorder", json={"order": [ids["b"], ids["a"], ids["b"], "ghost"]})
    assert r.status_code == 200
    assert outline(admin, lid) == [("b", 0), ("a", 0), ("added by someone else", 0)]


def test_tag_reorder_never_drops_tags(admin, lid):
    t1 = admin.post(f"/api/lists/{lid}/tags", json={"name": "one"}).get_json()["id"]
    t2 = admin.post(f"/api/lists/{lid}/tags", json={"name": "two"}).get_json()["id"]
    t3 = admin.post(f"/api/lists/{lid}/tags", json={"name": "three"}).get_json()["id"]
    admin.post(f"/api/lists/{lid}/tags/reorder", json={"order": [t3, t1]})
    assert [t["id"] for t in admin.get(f"/api/lists/{lid}").get_json()["tags"]] == [t3, t1, t2]


@pytest.mark.parametrize("color", ["red", "#12", "#gggggg", "url(javascript:1)", 7,
                                   "#fff; background: url(//evil)"])
def test_tag_color_must_be_hex(admin, lid, color):
    _assert_400(admin.post(f"/api/lists/{lid}/tags", json={"name": "t", "color": color}))
    tid = admin.post(f"/api/lists/{lid}/tags", json={"name": "t"}).get_json()["id"]
    _assert_400(admin.patch(f"/api/lists/{lid}/tags/{tid}", json={"color": color}))
    assert admin.patch(f"/api/lists/{lid}/tags/{tid}", json={"color": "#A1b2C3"}).status_code == 200


def test_views_and_list_fields_are_validated(admin, lid):
    for bad in ("x", [1], [{"name": "no id"}], [{"id": 1, "name": "n"}], [{"id": "v", "name": 5}]):
        _assert_400(admin.patch(f"/api/lists/{lid}", json={"views": bad}))
    _assert_400(admin.patch(f"/api/lists/{lid}", json={"views": [{"id": "v", "name": "n", "blob": "x" * 300_000}]}))
    _assert_400(admin.patch(f"/api/lists/{lid}", json={"active_view": {"id": 1}}))
    _assert_400(admin.patch(f"/api/lists/{lid}", json={"name": 12}))
    view = {"id": "v1", "name": "Mine", "textFilters": ["a.*"], "sort": None}
    r = admin.patch(f"/api/lists/{lid}", json={"views": [view], "active_view": "v1"})
    assert r.status_code == 200 and r.get_json()["views"] == [view]


def test_list_order_validated_and_cannot_break_listing(admin, lid):
    _assert_400(admin.patch("/api/me", json={"list_order": [["x"]]}))
    _assert_400(admin.patch("/api/me", json={"list_order": "abc"}))
    assert admin.patch("/api/me", json={"list_order": [lid, "../etc"]}).status_code == 200
    assert [l["id"] for l in admin.get("/api/lists").get_json()] == [lid]


@pytest.mark.parametrize("body", [
    {"username": ["alice"], "password": PASSWORD},
    {"username": "alice", "password": 12345678901},
    {"username": None, "password": None},
])
def test_login_with_wrong_types_is_400_not_500(admin, anon, body):
    _assert_400(anon.post("/api/login", json=body))


def test_account_endpoints_reject_wrong_types(admin):
    _assert_400(admin.post("/api/users", json={"username": {"a": 1}, "password": PASSWORD}))
    _assert_400(admin.patch("/api/me", json={"current_password": PASSWORD, "new_password": 1234567890123}))
    _assert_400(admin.post("/api/contacts/request", json={"username": 7}))
    _assert_400(admin.post("/api/contacts/accept", json={"user_id": ["x"]}))


def test_long_usernames_are_truncated(admin):
    r = admin.post("/api/users", json={"username": "u" * 500, "password": PASSWORD})
    assert r.status_code == 201 and len(r.get_json()["username"]) == 64


def test_bad_ids_and_tokens_do_not_crash(admin, anon, lid):
    assert admin.get("/api/lists/..%2F..%2Fusers").status_code == 404
    assert admin.post("/api/lists/zzzz/undo").status_code == 400
    assert admin.post("/api/lists/" + "a" * 500 + "/redo").status_code == 400
    admin.post(f"/api/lists/{lid}/api-token")
    r = anon.get(f"/api/lists/{lid}?token=p%C3%A4ssw%C3%B6rd")  # non-ASCII token
    assert r.status_code == 401


def test_oversized_request_is_rejected(admin, lid):
    r = admin.post(f"/api/lists/{lid}/items", data=b'{"text": "' + b"x" * (9 * 1024 * 1024) + b'"}',
                   content_type="application/json")
    assert r.status_code == 413
