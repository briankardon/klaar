"""Storage internals: keystream compatibility, plaintext cache, request lock."""

import hashlib
import hmac
import os
import struct
import threading

import pytest

from conftest import outline


def _reference_keystream(enc_key, nonce, length):
    """The original (pre-optimisation) keystream, kept here verbatim: files
    encrypted by every earlier version must keep decrypting."""
    out = bytearray()
    counter = 0
    while len(out) < length:
        out += hmac.new(enc_key, nonce + struct.pack(">Q", counter), hashlib.sha256).digest()
        counter += 1
    return bytes(out[:length])


@pytest.mark.parametrize("length", [0, 1, 31, 32, 33, 64, 1000, 65537])
def test_keystream_matches_original_construction(srv, length):
    key, nonce = os.urandom(32), os.urandom(16)
    assert srv._enc_keystream(key, nonce, length) == _reference_keystream(key, nonce, length)


def test_decrypts_blob_written_by_original_implementation(srv):
    key = os.urandom(32)
    srv._ENC_KEY_PATH.write_bytes(key)
    plaintext = b'{"hello": "world"}' * 50
    nonce = os.urandom(16)
    enc_key = hmac.new(key, nonce + b"enc", hashlib.sha256).digest()
    mac_key = hmac.new(key, nonce + b"mac", hashlib.sha256).digest()
    ks = _reference_keystream(enc_key, nonce, len(plaintext))
    ct = bytes(a ^ b for a, b in zip(plaintext, ks))
    tag = hmac.new(mac_key, nonce + ct, hashlib.sha256).digest()
    assert srv._decrypt_bytes(srv.ENC_MAGIC + nonce + tag + ct) == plaintext


def test_reads_are_served_from_cache_without_decrypting(srv, admin, new_list, monkeypatch):
    lid = new_list(("a", 0))
    admin.post("/api/admin/encryption/encrypt-now")
    admin.get(f"/api/lists/{lid}")  # warm

    calls = []
    real = srv._decrypt_bytes
    monkeypatch.setattr(srv, "_decrypt_bytes", lambda blob: calls.append(1) or real(blob))
    for _ in range(5):
        assert admin.get(f"/api/lists/{lid}/version").status_code == 200
    admin.post(f"/api/lists/{lid}/items", json={"text": "b"})
    assert outline(admin, lid) == [("a", 0), ("b", 0)]
    assert calls == []


def test_cached_objects_are_not_shared_between_requests(srv, admin, new_list):
    lid = new_list(("a", 0))
    first = srv._load_list(lid)
    first["items"].clear()  # a caller mutating its copy must not poison the cache
    assert outline(admin, lid) == [("a", 0)]


def test_file_replaced_on_disk_is_picked_up(srv, admin, new_list):
    lid = new_list(("a", 0))
    path = srv.DATA_DIR / f"{lid}.json"
    assert outline(admin, lid) == [("a", 0)]
    # Simulate an operator restoring/editing the file outside the server.
    import json
    data = json.loads(path.read_bytes())
    data["items"][0]["text"] = "edited on disk, and longer"
    path.write_bytes(json.dumps(data).encode())
    assert outline(admin, lid) == [("edited on disk, and longer", 0)]


def test_deleted_list_is_gone_despite_cache(admin, new_list):
    lid = new_list(("a", 0))
    admin.get(f"/api/lists/{lid}")
    assert admin.delete(f"/api/lists/{lid}").status_code == 204
    assert admin.get(f"/api/lists/{lid}").status_code == 404


def test_request_lock_is_released_after_errors(srv, admin, new_list):
    lid = new_list(("a", 0))
    assert admin.post(f"/api/lists/{lid}/items", json={"depth": "x"}).status_code == 400
    assert admin.get("/api/lists/nope").status_code == 404
    acquired = []
    t = threading.Thread(target=lambda: acquired.append(srv._request_lock.acquire(timeout=2)))
    t.start()
    t.join()
    assert acquired == [True]
    # (the helper thread exits still holding the RLock; give the module a new one)
    srv._request_lock = threading.RLock()


def test_concurrent_writers_do_not_lose_updates(srv, admin, new_list):
    lid = new_list()
    cookie = admin.get_cookie("session").value
    errors = []

    def worker(n):
        c = srv.app.test_client()
        c.set_cookie("session", cookie)
        for i in range(10):
            r = c.post(f"/api/lists/{lid}/items", json={"text": f"{n}-{i}"})
            if r.status_code != 201:
                errors.append(r.status_code)

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert len(outline(admin, lid)) == 40
