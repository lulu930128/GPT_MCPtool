from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import select

from memory_core.errors import OperationError
from memory_core.history_contract import HistoryGrant
from memory_core.models import AttachmentBlob, ClientCredential
from memory_core.operations import verify_sqlite_backup
from memory_core.recovery import restore_copy
from memory_core.services.history import rank

RECORDS = "/api/v1/records"
HISTORY = "/api/v1/history/query"
TIME = "2024-02-29T09:00:00+08:00"


def create(client, headers, title, **kwargs):
    resp = client.post(
        RECORDS,
        headers=headers,
        json={
            **dict(kind="event", title=title, occurred_start=TIME, date_precision="day"),
            **kwargs,
        },
    )
    assert resp.status_code == 201, resp.text
    return resp.json()


def experience(title, when=TIME, role="a", **extra):
    return dict(
        kind="state",
        domain="personal.experience",
        schema_name="personal_experience",
        occurred_start=when,
        payload=dict(
            subject="user",
            participants=None,
            applies_to_roles=[role],
            progress_status="reported_complete",
            state_key="taste",
            journeys=["coffee"],
            sources=[
                dict(
                    source_event_id=str(uuid4()),
                    history_id="h",
                    turn_id="t",
                    received_by_agent="a",
                    project_id="p",
                    observed_at=TIME,
                    reported_by="user",
                    evidence_kind="user_reported",
                )
            ],
            **extra,
        ),
    )


def test_knowledge_and_effective_time(client, admin_headers):
    def query(**kwargs):
        r = client.post(HISTORY, headers=admin_headers, json=kwargs)
        assert r.status_code == 200, r.text
        return r.json()

    a = create(client, admin_headers, "曾經喜歡", **experience("a"))
    cutoff = datetime.now(UTC).isoformat()
    resp = client.patch(
        RECORDS + "/" + a["id"],
        headers=admin_headers,
        json={"expected_version": 1, "title": "從前喜歡", "change_reason": "typo"},
    )
    assert resp.status_code == 200, resp.text
    create(client, admin_headers, "現在喜歡", **experience("b", "2025-02-01T00:00:00+08:00"))
    create(client, admin_headers, "無日期", occurred_start=None, date_precision="unknown")
    assert query(known_at=cutoff)["items"][0]["title"] == "曾經喜歡"
    assert query(effective_at=TIME)["items"][0]["title"] == "從前喜歡"
    result = query(effective_at="2026-01-01T00:00:00Z", journey="coffee")
    assert result["total"] == 1 and result["items"][0]["title"] == "現在喜歡"
    assert query(undated_only=True)["total"] == 1
    assert query(start=TIME, end="2025-02-01T00:00:00+08:00")["total"] == 1
    assert query(limit=1)["next_offset"] == 1
    assert (
        client.post(HISTORY, headers=admin_headers, json={"start": "2025-01-01"}).status_code == 422
    )
    client.delete(RECORDS + "/" + a["id"], headers=admin_headers, params={"expected_version": 2})
    assert query(known_at=cutoff)["total"] == 0


def test_automatic_grant_and_anniversary(client, admin_headers, reader_headers, database):
    create(client, admin_headers, "mine", **experience("a"))
    create(client, admin_headers, "another role", **experience("b", role="b"))
    create(client, admin_headers, "private", sensitivity="restricted", **experience("c"))
    create(client, admin_headers, "unknown", **experience("d", role="d"))
    body = dict(role="a", project="p", purpose="anniversary", on_day="2028-02-29", external=True)

    def get():
        return client.post(HISTORY, headers=reader_headers, json=body)

    assert get().status_code == 403
    with database.session_factory() as s:
        reader = s.scalar(select(ClientCredential).where(ClientCredential.name == "reader"))
        reader.scopes = ["history:read"]
        s.commit()
    g = HistoryGrant(client_name="reader", role="a", project="p", domains=["personal.experience"])
    client.app.state.settings.history_grants.append(g)
    assert get().status_code == 403
    g.external = True
    assert get().status_code == 403
    g.proactive = True
    assert [i["title"] for i in get().json()["items"]] == ["mine"]
    assert client.get(RECORDS, headers=reader_headers).status_code == 403
    body["on_day"] = "2027-02-28"
    assert get().json()["total"] == 0
    body["project"] = "another"
    assert get().status_code == 403


def test_history_ranges_and_growth(client, admin_headers):
    create(
        client,
        admin_headers,
        "上個月",
        date_precision="month",
        occurred_start="2024-02-01T00:00:00+08:00",
        occurred_end="2024-03-01T00:00:00+08:00",
    )
    result = client.post(HISTORY, headers=admin_headers, json={"start": TIME}).json()
    assert result["total"] == 1 and not result["day_counts"]
    assert not client.post(
        HISTORY, headers=admin_headers, json={"start": "2024-03-01T00:00:00+08:00"}
    ).json()["items"]
    for q, positive, negative in [
        ("太苦的酒", "Negroni 苦味", "喝酒"),
        ("日文練習", "自學日本語", "英文練習"),
        ("搬家", "moved", "遊戲"),
        ("朋友旅行", "trip with a friend", "朋友在家"),
    ]:
        assert rank(q, positive) > 0 and rank(q, negative) == 0


def test_attachment_restore(client, admin_headers, reader_headers, tmp_path, database):
    r = create(client, admin_headers, "圖片")
    url = RECORDS + "/" + r["id"] + "/attachments"

    def send(name="photo.png", version=1):
        return client.post(
            url,
            headers={**admin_headers, "content-type": "application/octet-stream"},
            content=b"fixture",
            params={"version": version, "filename": name},
        )

    assert send("../bad").status_code == 422
    assert send(version=2).status_code == 409
    row = send().json()
    assert row == send().json()
    path = "/api/v1/attachments/" + row["id"]
    assert client.get(path, headers=reader_headers).status_code == 403
    assert client.get(path, headers=admin_headers).content == b"fixture"
    assert client.get(url, params={"version": 1}, headers=admin_headers).json() == [row]
    backup = Path(client.post("/api/v1/admin/backup", headers=admin_headers).json()["file_path"])
    target = restore_copy(backup, tmp_path / "restored")
    assert target.read_bytes() == backup.read_bytes()
    with pytest.raises(FileExistsError):
        restore_copy(backup, tmp_path / "restored")
    import sqlite3

    with sqlite3.connect(target) as db:
        db.execute("UPDATE attachment_blobs SET content=?", (b"changed",))
    db.close()
    with pytest.raises(OperationError):
        verify_sqlite_backup(target)
    with database.session_factory() as session:
        assert len(list(session.scalars(select(AttachmentBlob)))) == 1
    client.delete(RECORDS + "/" + r["id"], headers=admin_headers, params={"expected_version": 1})
    assert client.get(path, headers=admin_headers).status_code == 404


def test_export_reader(client, admin_headers, tmp_path):
    from memory_core.portable import render_export

    create(client, admin_headers, "<script>bad()</script>")
    source = Path(client.post("/api/v1/admin/export", headers=admin_headers).json()["file_path"])
    dest = tmp_path / "reader"
    assert render_export(source, dest) == 1
    html = (dest / "history.html").read_text("utf8")
    assert "<script>" not in html and "&lt;script&gt;" in html
    assert "    {" in (dest / "history.md").read_text("utf8")
    with pytest.raises(FileExistsError):
        render_export(source, dest)


def test_media_completion_and_optional_vectors(client, admin_headers, tmp_path):
    create(
        client,
        admin_headers,
        "旅の記録",
        kind="state",
        domain="media.anime",
        schema_name="media_experience",
        occurred_start=None,
        date_precision="unknown",
        payload=dict(
            work_title="旅の記録",
            media_type="anime",
            progress="completed",
            completed_on="2025-04-02",
        ),
    )
    local = tmp_path / "vectors.json"
    local.write_text('{"遊記":[1,0],"旅の記録":[0.95,0.05],"音樂":[0,1]}', encoding="utf8")
    client.app.state.settings.history_vectors = local

    def query(topic):
        return client.post(
            HISTORY,
            headers=admin_headers,
            json=dict(
                topic=topic, start="2025-04-02T00:00:00+08:00", end="2025-04-03T00:00:00+08:00"
            ),
        ).json()

    assert query("音樂")["total"] == 0
    page = query("遊記")
    assert page["dense_query"] and page["day_counts"] == {"2025-04-02": 1}
    assert page["items"][0]["progress_status"] == "completed"
    assert page["reported_completions"] == 0


def test_anniversary_and_suggestions_are_evidence_bound(client, admin_headers):
    a = experience("first")
    b = experience("second")
    b["payload"]["progress_status"] = "blocked"
    first = create(client, admin_headers, "first", **a)
    second = create(client, admin_headers, "second", **b)
    create(client, admin_headers, "disputed", verification_status="disputed", **experience("third"))
    page = client.post(HISTORY, headers=admin_headers, json={"states_only": True}).json()
    assert page["reported_completions"] == 1
    assert page["growth"][0]["evidence"] == [{"record_id": first["id"], "version": 1}]
    assert page["suggestions"][0]["record_id"] == second["id"]
    review = client.post(
        HISTORY, headers=admin_headers, json={"purpose": "anniversary", "on_day": "2028-02-29"}
    ).json()
    assert [r["record_id"] for r in review["items"]] == [first["id"]]
