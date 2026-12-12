from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest

from memory_core.record_schemas.experience import ExperienceGrant

BASE = "/api/v1/experiences"
FORM = BASE + "/formations"
TIME = "2026-12-11T08:30:00+08:00"


def job(client, findings=None):
    grant = ExperienceGrant(
        grant_id=uuid4(),
        client_name="admin",
        character_id="kuro_01",
        project_id="fixture",
        since=TIME,
    )
    client.app.state.settings.experience_grants.append(grant)
    return dict(
        grant_id=str(grant.grant_id),
        operation_id=str(uuid4()),
        formation_revision=1,
        source=dict(
            source_event_id=str(uuid4()),
            history_id="isolated",
            turn_id="turn",
            received_by_agent="kuro_01",
            project_id="fixture",
            observed_at=TIME,
            reported_by="user",
            evidence_kind="user_reported",
        ),
        findings=findings
        if findings is not None
        else [
            dict(
                title="A synthetic milestone",
                subject="user",
                participants=["user", "friend"],
                progress_status="reported_complete",
                occurred_start=TIME,
                date_precision="day",
                applies_to_roles=["kuro_01"],
            )
        ],
    )


def test_diagnostic_reports_only_own_grants(client, admin_headers, reader_headers):
    body = job(client)
    params = {"include_own_grants": True}
    other = client.get(BASE + "/status", params=params, headers=reader_headers).json()
    assert other["grants"] == []
    own = client.get(BASE + "/status", params=params, headers=admin_headers).json()
    assert own["client_name"] == "admin" and own["grants"][0]["grant_id"] == body["grant_id"]
    assert "grants" not in client.get(BASE + "/status", headers=admin_headers).json()


def test_concurrent_replay_conflict_and_effective_timeline(client, admin_headers, reader_headers):
    body = job(client)

    def post():
        return client.post(FORM, headers=admin_headers, json=body)

    with ThreadPoolExecutor(2) as executor:
        future = executor.submit(post)
        second = post()
        first = future.result()
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()
    receipt = client.get(FORM + "/" + body["operation_id"], headers=admin_headers).json()
    assert receipt == first.json() and receipt["status"] == "committed"
    (output,) = receipt["outputs"]
    query = dict(project="fixture", role="yumi_01", topic="milestone")

    def timeline():
        return client.get(BASE + "/timeline", params=query, headers=reader_headers).json()

    (item,) = timeline()["items"]
    assert not item["applicable"] and item["participants"] == ["user", "friend"]
    assert (
        item["sources"] == [body["source"]]
        or item["sources"][0]["evidence_kind"] == "user_reported"
    )
    assert item["record_id"] == output["record_id"] and item["version"] == 1
    query["role"] = "kuro_01"
    assert timeline()["items"][0]["applicable"]
    body["findings"][0]["title"] = "changed"
    assert post().status_code == 409
    ref = "/api/v1/records/" + item["record_id"]
    assert (
        client.patch(
            ref,
            headers=admin_headers,
            json=dict(
                expected_version=1, title="Corrected milestone", change_reason="reported typo"
            ),
        ).status_code
        == 200
    )
    assert timeline()["items"][0]["version"] == 2
    assert client.get(ref + "/revisions/1", headers=reader_headers).json()["title"] == item["title"]
    assert (
        client.delete(ref, headers=admin_headers, params=dict(expected_version=2)).status_code
        == 200
    )
    assert timeline()["items"] == []


def test_empty_reformation_and_exclusion(client, admin_headers):
    body = job(client, [])

    def post():
        return client.post(FORM, headers=admin_headers, json=body)

    assert post().json()["status"] == "no_new_record"
    body.update(
        formation_revision=2,
        operation_id=str(uuid4()),
        findings=[dict(title="A decision", subject="user", participants=None, kind="decision")],
    )
    body["source"]["history_id"] = "different"
    assert post().status_code == 409
    body["source"]["history_id"] = "isolated"
    recorded = post().json()
    assert recorded == post().json() and recorded["status"] == "committed"
    url = BASE + "/sources/" + body["source"]["source_event_id"]
    assert client.delete(url, headers=admin_headers).status_code == 204
    assert post().json()["status"] == "excluded"
    body.update(formation_revision=3, operation_id=str(uuid4()))
    assert post().status_code == 410


def test_permission_and_grant_must_both_match(
    client, candidate_headers, review_headers, admin_headers
):
    body = job(client)
    for headers in [candidate_headers, review_headers]:
        assert client.post(FORM, headers=headers, json=body).status_code == 403
    body["source"]["received_by_agent"] = "yumi_01"
    assert client.post(FORM, headers=admin_headers, json=body).status_code == 403
    assert client.get(FORM + "/" + body["operation_id"], headers=admin_headers).status_code == 404
    body["source"].update(received_by_agent="kuro_01", reported_by="assistant")
    assert client.post(FORM, headers=admin_headers, json=body).status_code == 422
    body["source"]["evidence_kind"] = "assistant_claim"
    assert client.post(FORM, headers=admin_headers, json=body).status_code == 403


@pytest.mark.parametrize("relation", ["same_event", "corrects", "advances", "disputes"])
def test_bound_relation_replays_once_and_suppresses_import(client, admin_headers, relation):
    first = job(client)
    first["source"]["observed_at"] = "2026-12-12T00:01:00+08:00"
    first["findings"][0]["occurred_start"] = first["source"]["observed_at"]
    reply = client.post(FORM, headers=admin_headers, json=first)
    original = reply.json()["outputs"][0]["record_id"]
    second = job(client)
    second["source"]["received_by_agent"] = "yumi_01"
    second["findings"][0]["title"] = "Updated milestone"
    grant = client.app.state.settings.experience_grants[-1]
    grant.character_id = "yumi_01"
    second["relation"] = dict(relation=relation, target_id=original, expected_version=1)
    assert client.post(FORM, headers=admin_headers, json=second).status_code == 403
    grant.allowed_relations = [relation]
    reply = client.post(FORM, headers=admin_headers, json=second)
    assert reply.status_code == 200, reply.text
    assert client.post(FORM, headers=admin_headers, json=second).json() == reply.json()
    query = dict(role="kuro_01", project="fixture")
    rows = client.get(BASE + "/timeline", params=query, headers=admin_headers).json()["items"]
    assert len(rows) == (1 if relation in {"same_event", "corrects"} else 2)
    row = next(r for r in rows if r["record_id"] == original)
    if relation != "corrects":
        assert row["event_local_date"] == "2026-12-12"
    if relation in {"same_event", "corrects"}:
        assert len(row["sources"]) == 2 and row["version"] == 2
        assert row["title"] == (
            "Updated milestone" if relation == "corrects" else "A synthetic milestone"
        )
    if relation == "disputes":
        assert all(r["verification_status"] == "disputed" for r in rows)
    if relation == "advances":
        assert any(r["advances_ref"] == "record:" + original for r in rows)
    assert (
        client.delete(
            BASE + "/sources/" + second["source"]["source_event_id"], headers=admin_headers
        ).status_code
        == 204
    )
    response = client.post(
        "/api/v1/records",
        headers=admin_headers,
        json=dict(
            kind="event",
            domain="personal.experience",
            schema_name="personal_experience",
            title="Replay",
            payload=dict(
                subject="user",
                participants=None,
                applies_to_roles=[],
                progress_status="unknown",
                sources=[second["source"]],
            ),
        ),
    )
    assert response.status_code == 422
