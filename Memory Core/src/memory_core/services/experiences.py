"""Receive source formations and their immutable result in the Record transaction."""

import hashlib
import json
from datetime import datetime
from typing import Any
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy import func, select, update
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from memory_core.errors import AuthorizationError, DomainError, NotFoundError, VersionConflictError
from memory_core.models import ExcludedExperienceSource, FormationReceipt, Record
from memory_core.record_schemas.experience import (
    ExperienceGrant,
    ExperiencePayload,
    ExperienceRelation,
    Formation,
)
from memory_core.schemas import DatePrecision, RecordCreate, RecordKind, RecordUpdate
from memory_core.security import ClientPrincipal
from memory_core.services import records


def conflict(reason: str) -> DomainError:
    return DomainError(409, reason, "Resolve the original source operation before continuing.")


def receipt_view(row: FormationReceipt) -> dict[str, Any]:
    return {
        "source_event_id": row.source_event_id,
        "formation_revision": row.formation_revision,
        "operation_id": row.operation_id,
        "outputs": row.outputs,
        "status": "excluded" if row.excluded else "committed" if row.outputs else "no_new_record",
        "received_at": row.created_at,
        "coverage": "remote_head_unknown",
    }


def receipt(session: Session, principal: ClientPrincipal, operation_id: UUID) -> dict[str, Any]:
    row = session.get(FormationReceipt, (principal.id, str(operation_id)))
    if row is None:
        raise NotFoundError("formation receipt")
    return receipt_view(row)


def request_digest(job: Formation) -> str:
    document = job.model_dump(mode="json")
    # Preserve receipt identity for v1 requests predating interval support.
    for finding in document["findings"]:
        for field in ("occurred_end", "state_key", "journeys", "valid_from"):
            if not finding.get(field):
                finding.pop(field, None)
    return hashlib.sha256(
        json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def form(
    session: Session,
    principal: ClientPrincipal,
    job: Formation,
    grants: list[ExperienceGrant],
    request_id: str | None,
) -> dict[str, Any]:
    source = job.source
    digest = request_digest(job)
    operation_id = str(job.operation_id)
    source_key = (
        FormationReceipt.client_id == principal.id,
        FormationReceipt.source_event_id == source.source_event_id,
    )
    # Reserve the SQLite writer before checking source revision and suppression.
    reserved = session.execute(
        insert(FormationReceipt)
        .values(
            client_id=principal.id,
            operation_id=operation_id,
            source_event_id=source.source_event_id,
            formation_revision=job.formation_revision,
            digest=digest,
            outputs=[],
        )
        .on_conflict_do_nothing()
    )
    row = session.get(FormationReceipt, (principal.id, operation_id))
    if row is None:
        raise conflict("formation_identity_conflict")
    if not getattr(reserved, "rowcount", 0):
        if row.digest != digest:
            raise conflict("formation_identity_conflict")
        return receipt_view(row)
    if not any(
        g.grant_id == job.grant_id
        and g.client_name == principal.name
        and g.character_id == source.received_by_agent
        and g.project_id == source.project_id
        and source.observed_at >= g.since
        and (job.relation is None or job.relation.relation in g.allowed_relations)
        for g in grants
    ):
        raise AuthorizationError("No matching source grant")
    if source.reported_by != "user":
        raise AuthorizationError("Automatic formation requires a personal user statement")
    if job.relation:
        target = records.get_record(session, str(job.relation.target_id), allow_restricted=False)
        if (
            len(job.findings) != 1
            or target.created_by_client_id != principal.id
            or target.schema_name != "personal_experience"
            or target.sensitivity != "personal"
            or target.handling_policy != "normal"
            or target.payload["sources"][0]["project_id"] != source.project_id
        ):
            raise AuthorizationError("Relation is outside the selected personal scope")
    if session.get(ExcludedExperienceSource, source.source_event_id):
        raise DomainError(410, "source_excluded", "This source is excluded from formation.")
    prior = session.scalar(
        select(FormationReceipt)
        .where(*source_key, FormationReceipt.operation_id != operation_id)
        .order_by(FormationReceipt.formation_revision.desc())
        .limit(1)
    )
    if job.formation_revision != (prior.formation_revision + 1 if prior else 1):
        raise conflict("formation_revision_conflict")
    if prior and prior.outputs:
        raise conflict("existing_outputs_require_revision")
    if prior:
        prior_request = job.model_copy(
            update=dict(
                formation_revision=prior.formation_revision,
                operation_id=UUID(prior.operation_id),
                findings=[],
                relation=None,
            )
        )
        if request_digest(prior_request) != prior.digest:
            raise conflict("original_source_or_grant_changed")
    outputs: list[dict[str, Any]] = []
    for finding in job.findings:
        payload = ExperiencePayload(
            **finding.model_dump(
                exclude={"title", "kind", "occurred_start", "occurred_end", "date_precision"}
            ),
            sources=[source],
        )
        record = records.create_record(
            session,
            principal,
            RecordCreate(
                kind=RecordKind(finding.kind),
                domain="personal.experience",
                schema_name="personal_experience",
                title=finding.title,
                payload=payload.model_dump(mode="json"),
                source_type="conversation",
                source_reference=source.source_event_id,
                occurred_start=finding.occurred_start,
                occurred_end=finding.occurred_end,
                date_precision=DatePrecision(finding.date_precision),
            ),
            request_id=request_id,
            change_reason="opt-in source formation",
        )
        outputs.append({"record_id": record.id, "version": record.version})
    if job.relation:
        related = relate(
            session,
            principal,
            str(job.relation.target_id),
            ExperienceRelation(
                relation=job.relation.relation,
                original_version=job.relation.expected_version,
                incoming_record_id=record.id,
                incoming_version=record.version,
                reason="explicit source relation: " + source.source_event_id,
            ),
            request_id,
        )
        outputs = [
            dict(record_id=related["original_id"], version=related["original_version"]),
            dict(record_id=related["incoming_id"], version=related["incoming_version"]),
        ]
    row.outputs = outputs
    session.flush()
    return receipt_view(row)


def exclude(
    session: Session, principal: ClientPrincipal, source_id: str, request_id: str | None
) -> None:
    """Suppress future formation. Archive original outputs; audit and revisions are retained."""
    session.execute(
        insert(ExcludedExperienceSource).values(source_event_id=source_id).on_conflict_do_nothing()
    )
    session.execute(
        update(FormationReceipt)
        .where(FormationReceipt.source_event_id == source_id)
        .values(excluded=True)
    )
    sources = func.json_each(Record.payload, "$.sources").table_valued("value")
    matches = (
        select(1)
        .select_from(sources)
        .where(func.json_extract(sources.c.value, "$.source_event_id") == source_id)
        .correlate(Record)
    )
    affected = session.scalars(
        select(Record).where(
            Record.schema_name == "personal_experience",
            Record.deleted_at.is_(None),
            matches.exists(),
        )
    ).all()
    for record in affected:
        records.archive_record(
            session,
            principal,
            record.id,
            expected_version=record.version,
            change_reason="source excluded",
            request_id=request_id,
        )


def timeline(
    session: Session,
    principal: ClientPrincipal,
    role: str,
    project: str,
    topic: str,
    start: datetime | None,
    end: datetime | None,
    limit: int,
    offset: int,
    *,
    profile_only: bool,
) -> dict[str, Any]:
    query = records._base_record_query(
        include_deleted=False, allow_restricted=principal.has_scope("restricted:read")
    )
    query = query.where(
        Record.schema_name == "personal_experience",
        Record.schema_version == 1,
        Record.lifecycle_status == "active",
        Record.payload["sources"][0]["project_id"].as_string() == project,
    )
    if topic:
        query = query.where(
            Record.title.contains(topic, autoescape=True)
            | Record.payload["topic"].as_string().contains(topic, autoescape=True)
        )
    if profile_only:
        query = query.where(Record.kind == "state")
    if start:
        query = query.where((Record.occurred_start >= start) | (Record.occurred_end > start))
    if end:
        query = query.where(Record.occurred_start < end)
    rows = session.scalars(
        query.order_by(func.coalesce(Record.occurred_start, Record.created_at).desc(), Record.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    items = []
    for record in rows[:limit]:
        payload = record.payload
        roles = payload["applies_to_roles"]
        tz = (
            ZoneInfo(record.timezone_name)
            if record.timezone_name
            else datetime.fromisoformat(payload["sources"][0]["observed_at"]).tzinfo
        )
        local_date = record.occurred_start.astimezone(tz).date() if record.occurred_start else None
        items.append(
            dict(
                record_id=record.id,
                version=record.version,
                title=record.title,
                kind=record.kind,
                recorded_at=record.created_at,
                occurred_start=record.occurred_start,
                occurred_end=record.occurred_end,
                event_local_date=local_date if record.date_precision in {"day", "exact"} else None,
                date_precision=record.date_precision,
                verification_status=record.verification_status,
                **payload,
                applicable=not roles or role in roles,
            )
        )
    return dict(
        items=items,
        next_offset=offset + limit if len(rows) > limit else None,
        latest_source_on_page=max(
            (s["observed_at"] for item in items for s in item["sources"]),
            key=datetime.fromisoformat,
            default=None,
        ),
        coverage="remote_head_unknown",
        chatgpt_capture="not_connected",
    )


def relate(
    session: Session,
    principal: ClientPrincipal,
    original_id: str,
    change: ExperienceRelation,
    request_id: str | None,
) -> dict[str, Any]:
    """Apply an explicitly resolved identity. Never merge on title or embedding similarity."""
    allow = principal.has_scope("restricted:read")
    original = records.get_record(session, original_id, allow_restricted=allow)
    incoming = records.get_record(session, change.incoming_record_id, allow_restricted=allow)
    if original.id == incoming.id:
        raise conflict("same_record")
    for row, version in [(original, change.original_version), (incoming, change.incoming_version)]:
        if row.version != version:
            raise VersionConflictError(version, row.version)
        if row.schema_name != "personal_experience" or row.lifecycle_status != "active":
            raise conflict("invalid_experience_target")

    def scope(row: Record) -> tuple[str, str, str]:
        return (row.payload["sources"][0]["project_id"], row.sensitivity, row.handling_policy)

    if scope(original) != scope(incoming):
        raise conflict("experience_scope_mismatch")

    def revise(row: Record, **changes: Any) -> Record:
        return records.update_record(
            session,
            principal,
            row.id,
            RecordUpdate(expected_version=row.version, change_reason=change.reason, **changes),
            request_id=request_id,
        )

    if change.relation in {"same_event", "corrects"}:
        sources = {s["source_event_id"]: s for s in original.payload["sources"]}
        sources.update({s["source_event_id"]: s for s in incoming.payload["sources"]})
        corrected = change.relation == "corrects"
        source_row = incoming if corrected else original
        fields: dict[str, Any] = dict(
            title=source_row.title,
            payload={**source_row.payload, "sources": list(sources.values())},
        )
        if corrected:
            fields.update(
                occurred_start=source_row.occurred_start,
                occurred_end=source_row.occurred_end,
                date_precision=source_row.date_precision,
                timezone_name=source_row.timezone_name,
            )
        revise(original, **fields)
        revise(incoming, lifecycle_status="superseded")
    elif change.relation == "advances":
        revise(incoming, payload={**incoming.payload, "advances_ref": "record:" + original.id})
    else:
        revise(original, verification_status="disputed")
        revise(incoming, verification_status="disputed")
    if change.relation != "advances":
        records.create_link(
            session,
            principal,
            incoming.id,
            change.relation,
            original.id,
            target_revision_no=original.version,
            request_id=request_id,
        )
    return dict(
        original_id=original.id,
        original_version=original.version,
        incoming_id=incoming.id,
        incoming_version=incoming.version,
        relation=change.relation,
    )
