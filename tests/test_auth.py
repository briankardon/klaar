"""Accounts, sessions, login throttling."""

from conftest import PASSWORD


def _login(client, username, password=PASSWORD):
    return client.post("/api/login", json={"username": username, "password": password})


def test_setup_creates_admin_and_only_runs_once(srv, anon):
    r = anon.post("/api/setup", json={"username": "alice", "password": PASSWORD})
    assert r.status_code == 201
    me = anon.get("/api/me").get_json()
    assert me["username"] == "alice" and me["admin"] is True
    r = srv.app.test_client().post("/api/setup", json={"username": "mallory", "password": PASSWORD})
    assert r.status_code == 400


def test_api_requires_auth(admin, anon):
    assert anon.get("/api/lists").status_code == 401
    assert anon.get("/api/me").status_code == 401


def test_short_passwords_rejected(admin):
    short = "x" * (9)
    r = admin.post("/api/users", json={"username": "bob", "password": short})
    assert r.status_code == 400
    r = admin.patch("/api/me", json={"current_password": PASSWORD, "new_password": short})
    assert r.status_code == 400


def test_session_cookie_attributes(admin, anon):
    r = _login(anon, "alice")
    cookie = r.headers["Set-Cookie"]
    assert "SameSite=Lax" in cookie and "HttpOnly" in cookie
    assert "Secure" not in cookie  # plain http
    r = anon.post("/api/login", json={"username": "alice", "password": PASSWORD},
                  headers={"X-Forwarded-Proto": "https"})
    assert "Secure" in r.headers["Set-Cookie"]


def test_password_change_signs_out_other_sessions(srv, admin):
    other = srv.app.test_client()
    assert _login(other, "alice").status_code == 200
    assert other.get("/api/me").status_code == 200

    r = admin.patch("/api/me", json={"current_password": PASSWORD, "new_password": "a-brand-new-password"})
    assert r.status_code == 200
    assert admin.get("/api/me").status_code == 200   # the changing session survives
    assert other.get("/api/me").status_code == 401   # the other one does not
    assert _login(other, "alice").status_code == 401  # old password is dead
    assert _login(other, "alice", "a-brand-new-password").status_code == 200


def test_password_change_requires_current_password(admin):
    r = admin.patch("/api/me", json={"current_password": "wrong", "new_password": "a-brand-new-password"})
    assert r.status_code == 403


def test_admin_reset_signs_target_out(admin, bob):
    assert bob.get("/api/me").status_code == 200
    r = admin.patch(f"/api/users/{bob.user_id}", json={"password": "reset-by-the-admin"})
    assert r.status_code == 200
    assert bob.get("/api/me").status_code == 401
    assert admin.get("/api/me").status_code == 200


def test_login_throttle_locks_username_then_releases(srv, admin, bob, anon, monkeypatch):
    for _ in range(srv.LOGIN_MAX_FAILURES_PER_USER):
        assert _login(anon, "bob", "wrong").status_code == 401
    r = _login(anon, "BOB")  # correct password, different case: still locked
    assert r.status_code == 429
    assert int(r.headers["Retry-After"]) > 0
    # Other accounts are unaffected.
    assert _login(anon, "alice").status_code == 200
    # After the window passes, the lock lifts.
    real = srv.time.monotonic
    monkeypatch.setattr(srv.time, "monotonic", lambda: real() + srv.LOGIN_WINDOW_SECONDS + 1)
    assert _login(anon, "bob").status_code == 200


def test_successful_login_resets_failure_count(srv, admin, bob, anon):
    for _ in range(srv.LOGIN_MAX_FAILURES_PER_USER - 1):
        _login(anon, "bob", "wrong")
    assert _login(anon, "bob").status_code == 200
    for _ in range(srv.LOGIN_MAX_FAILURES_PER_USER - 1):
        assert _login(anon, "bob", "wrong").status_code == 401
    assert _login(anon, "bob").status_code == 200


def test_non_admin_cannot_use_admin_endpoints(bob):
    assert bob.get("/api/users").status_code == 403
    assert bob.post("/api/users", json={"username": "eve", "password": PASSWORD}).status_code == 403
    assert bob.get("/api/admin/encryption").status_code == 403
    assert bob.get("/api/admin/invites").status_code == 403


def test_registration_closed_without_invite_and_invite_is_single_use(srv, admin, anon):
    body = {"username": "carol", "password": PASSWORD, "email": "carol@example.com"}
    assert anon.post("/api/register", json=body).status_code == 403

    token = admin.post("/api/admin/invites", json={"label": "for carol"}).get_json()["token"]
    r = anon.post("/api/register", json={**body, "invite_token": token})
    assert r.status_code == 201
    r = srv.app.test_client().post(
        "/api/register", json={**body, "username": "dave", "invite_token": token})
    assert r.status_code == 403


def test_removed_debug_endpoint_stays_removed(admin):
    assert admin.post("/api/lists/generate-test", json={}).status_code in (404, 405)
