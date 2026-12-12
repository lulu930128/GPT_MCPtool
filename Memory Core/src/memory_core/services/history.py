"""As-of projections. Current revocations always take precedence over past visibility."""

from collections import Counter, defaultdict
from datetime import UTC, datetime
from math import sqrt
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from memory_core.errors import AuthorizationError
from memory_core.history_contract import HistoryGrant, HistoryQuery
from memory_core.models import Entity, Record, RecordEntity, RecordLink, Revision
from memory_core.schemas import RecordRead
from memory_core.security import ClientPrincipal
from memory_core.services.history_vectors import vocabulary
from memory_core.services.records import _base_record_query

SCAN_LIMIT = 10000
# Sparse local concept vectors. No embedding provider or raw text cache.
CONCEPTS = (
    ("苦味", "太苦", "很苦", "偏苦", "苦澀", "bitter"),
    ("酒", "調酒", "cocktail", "negroni", "威士忌", "whisky", "whiskey"),
    ("旅行", "旅遊", "出遊", "觀光", "旅程", "travel", "trip"),
    ("日本語", "日文", "日語", "japanese"),
    ("學習", "自學", "練習", "複習", "讀書", "study", "learn"),
    ("第一次", "首次", "初次", "初體驗", "first time"),
    ("搬家", "搬遷", "搬到", "喬遷", "moved"),
    ("朋友", "好友", "友人", "friend"),
    ("喜歡", "偏好", "愛喝", "最愛", "prefer"),
    ("跑步", "慢跑", "路跑", "馬拉松", "running"),
    ("卡住", "受阻", "困難", "失敗", "blocked"),
    ("完成", "達成", "成功", "通過", "finished"),
)


def vector(text: str) -> set[int]:
    return {i for i, words in enumerate(CONCEPTS) if any(w in text for w in words)}


def rank(query: str, text: str) -> float:
    needle, document = query.casefold(), text.casefold()
    if needle in document:
        return 2.0
    left, right = vector(needle), vector(document)
    semantic = len(left & right) / sqrt(len(left) * len(right)) if left and right else 0.0
    grams = {needle[i : i + 2] for i in range(len(needle) - 1)}
    lexical = sum(g in document for g in grams) / max(len(grams), 1)
    if (left and len(left & right) / len(left) < 0.66) or (not left and lexical < 0.5):
        return 0.0
    return round(semantic + lexical, 4)


def authorize(
    principal: ClientPrincipal, q: HistoryQuery, grants: list[HistoryGrant]
) -> HistoryGrant | None:
    if (
        not q.external
        and principal.require("records:read", "records:write")
        and q.purpose in {"review", "anniversary"}
    ):
        return None
    if principal.has_scope("history:read"):
        for g in grants:
            if (
                g.client_name == principal.name
                and g.role == q.role
                and g.project == q.project
                and (not q.external or g.external)
                and (q.purpose != "reference" or g.reference)
                and (q.purpose != "review" or g.review)
                and (q.purpose != "anniversary" or g.proactive)
            ):
                return g
    raise AuthorizationError("No matching history grant")


def visible(r: RecordRead, q: HistoryQuery, grant: HistoryGrant | None) -> bool:
    if r.deleted_at or (q.domain and q.domain != r.domain):
        return False
    if grant and (
        r.domain not in grant.domains
        or r.sensitivity not in {"personal", "public"}
        or r.handling_policy != "normal"
    ):
        return False
    if r.schema_name == "personal_experience":
        sources = r.payload.get("sources", [])
        if not sources or (
            q.project is not None and any(s["project_id"] != q.project for s in sources)
        ):
            return False
        roles = r.payload.get("applies_to_roles", [])
        if (grant or q.role) and roles and q.role not in roles:
            return False
    elif q.project is not None:
        project = r.payload.get("project_id", "") if r.schema_name == "generic" else ""
        if q.project != project:
            return False
    return True


def snapshots(
    session: Session, principal: ClientPrincipal, q: HistoryQuery, grant: HistoryGrant | None
) -> tuple[list[RecordRead], bool]:
    allow = principal.has_scope("restricted:read") and grant is None
    stmt = _base_record_query(include_deleted=False, allow_restricted=allow)
    if q.states_only:
        stmt = stmt.where(Record.kind == "state")
    if grant:
        stmt = stmt.where(
            Record.domain.in_(grant.domains), Record.sensitivity.in_(["public", "personal"])
        )
    if q.domain:
        stmt = stmt.where(Record.domain == q.domain)
    if not q.known_at:
        if q.undated_only:
            stmt = stmt.where(Record.occurred_start.is_(None))
        if not q.effective_at and (q.start or q.end):
            # Keep undated matches for coverage while narrowing dated rows before the scan cap.
            if q.start:
                stmt = stmt.where(
                    (Record.occurred_start >= q.start)
                    | (Record.occurred_end > q.start)
                    | Record.occurred_start.is_(None)
                )
            if q.end:
                stmt = stmt.where((Record.occurred_start < q.end) | Record.occurred_start.is_(None))
    if q.known_at:
        latest = (
            select(Revision.target_id, func.max(Revision.revision_no).label("n"))
            .where(Revision.target_type == "record", Revision.created_at <= q.known_at)
            .group_by(Revision.target_id)
            .subquery()
        )
        stmt = (
            stmt.join(latest, Record.id == latest.c.target_id)
            .join(
                Revision,
                (Revision.target_type == "record")
                & (Revision.target_id == Record.id)
                & (Revision.revision_no == latest.c.n),
            )
            .add_columns(Revision.new_data)
        )
    else:
        stmt = stmt.where(Record.lifecycle_status == "active")
    rows: list[RecordRead] = []
    for index, result in enumerate(
        session.execute(
            stmt.order_by(Record.created_at.desc(), Record.id)
            .limit(SCAN_LIMIT + 1)
            .execution_options(yield_per=128)
        )
    ):
        if index == SCAN_LIMIT:
            return rows, True
        r = RecordRead.model_validate(result[0])
        if not visible(r, q, grant):
            continue
        if q.known_at:
            r = RecordRead.model_validate(result[1])
            if not visible(r, q, grant) or (not allow and r.sensitivity == "restricted"):
                continue
        if r.schema_name == "media_experience" and not r.occurred_start:
            completed = r.payload.get("completed_on")
            if completed and r.payload.get("progress") == "completed":
                r.occurred_start = datetime.fromisoformat(completed).replace(
                    tzinfo=ZoneInfo(q.timezone)
                )
                r.date_precision = "day"
        if r.lifecycle_status == "active":
            rows.append(r)
    return rows, False


def state_interval(r: RecordRead) -> tuple[datetime | None, datetime | None]:
    if r.schema_name != "personal_experience":
        return r.occurred_start, r.occurred_end
    a, b = r.payload.get("valid_from"), r.payload.get("valid_to")
    return datetime.fromisoformat(a) if a else r.occurred_start, datetime.fromisoformat(
        b
    ) if b else None


def states(rows: list[RecordRead], at: datetime) -> tuple[list[RecordRead], int]:
    other = []
    groups: dict[tuple[Any, ...], list[tuple[datetime, RecordRead]]] = defaultdict(list)
    conflicts = 0
    for r in rows:
        if r.kind != "state":
            if r.occurred_start and r.occurred_start <= at:
                other.append(r)
            continue
        start, end = state_interval(r)
        if not start or at < start:
            continue
        key = r.payload.get("state_key") if r.schema_name == "personal_experience" else None
        if key:
            groups[
                (
                    r.domain,
                    r.payload["sources"][0]["project_id"],
                    r.payload["subject"],
                    key,
                    tuple(sorted(r.payload.get("applies_to_roles", []))),
                )
            ].append((start, r))
        elif not end or at < end:
            other.append(r)
    for items in groups.values():
        newest = max(d for d, _ in items)
        matches = [
            r
            for d, r in items
            if d == newest and ((until := state_interval(r)[1]) is None or at < until)
        ]
        if len(matches) > 1:
            conflicts += 1
        other.extend(matches)
    return other, conflicts


def history(
    session: Session,
    principal: ClientPrincipal,
    q: HistoryQuery,
    grants: list[HistoryGrant],
    vector_path: Path | None = None,
) -> dict[str, Any]:
    grant = authorize(principal, q, grants)
    model = vocabulary(vector_path) if q.topic else None
    vector_query = model.encode(q.topic) if model and q.topic else ()
    rows, partial = snapshots(session, principal, q, grant)
    conflicts = 0
    if q.effective_at:
        rows, conflicts = states(rows, q.effective_at)
    ids = {r.id for r in rows}
    related: dict[str, set[str]] = defaultdict(set)
    # Never project the present link graph into an earlier point in time.
    if not q.known_at:
        for a, b in session.execute(
            select(RecordLink.subject_record_id, RecordLink.object_record_id).where(
                RecordLink.removed_at.is_(None)
            )
        ):
            if a in ids and b in ids:
                related[a].add(b)
                related[b].add(a)
    names: dict[str, list[str]] = defaultdict(list)
    if q.topic and not q.known_at and principal.has_scope("entities:read") and grant is None:
        entities = (
            select(RecordEntity.record_id, Entity.name, Entity.canonical_name)
            .join(Entity, Entity.id == RecordEntity.entity_id)
            .where(Entity.deleted_at.is_(None))
        )
        if not principal.has_scope("restricted:read"):
            entities = entities.where(
                Entity.sensitivity != "restricted", Entity.handling_policy != "company_restricted"
            )
        for record_id, name, alias in session.execute(entities):
            if record_id in ids:
                names[record_id].extend((name, alias or ""))
    zone = ZoneInfo(q.timezone)
    today = q.on_day or datetime.now(zone).date()
    items: list[dict[str, Any]] = []
    unknown = 0
    for r in rows:
        payload = r.payload if r.schema_name == "personal_experience" else {}
        sources = payload.get("sources", [])
        journeys = payload.get("journeys", [])
        if q.journey and q.journey not in journeys:
            continue
        if q.related_to and r.id not in related[q.related_to]:
            continue
        media = r.payload if r.schema_name == "media_experience" else {}
        document = (
            " ".join(
                [
                    r.title,
                    r.summary or "",
                    r.body_markdown or "",
                    payload.get("topic", ""),
                    *journeys,
                    *names.get(r.id, []),
                    media.get("work_title") or "",
                    *media.get("aliases", []),
                ]
            )
            if q.topic
            else ""
        )
        score = rank(q.topic, document) if q.topic else 0.0
        if model and vector_query and score < 1.0:
            score = max(score, model.similarity(vector_query, document))
        if q.topic and not score:
            continue
        start = r.occurred_start
        if not start:
            unknown += 1
        if q.undated_only and start:
            continue
        if q.start and (
            not start or (start < q.start and (not r.occurred_end or r.occurred_end <= q.start))
        ):
            continue
        if q.end and (not start or start >= q.end):
            continue
        local = start.astimezone(zone).date() if start else None
        precise = r.date_precision in {"day", "exact"}
        if (q.purpose == "anniversary" or q.anniversary_only) and (
            r.sensitivity not in {"public", "personal"}
            or r.handling_policy != "normal"
            or (media and media.get("progress") != "completed")
            or not precise
            or not local
            or local.year >= today.year
            or (local.month, local.day) != (today.month, today.day)
            or r.verification_status != "confirmed"
            or payload.get("progress_status") in {"planned", "cancelled", "blocked", "in_progress"}
            or any(s["evidence_kind"] not in {"user_reported", "tool_observed"} for s in sources)
        ):
            continue
        valid = state_interval(r) if r.kind == "state" else (None, None)
        items.append(
            dict(
                record_id=r.id,
                version=r.version,
                title=r.title,
                domain=r.domain,
                kind=r.kind,
                occurred_start=start,
                occurred_end=r.occurred_end,
                event_local_date=local if precise else None,
                date_precision=r.date_precision,
                recorded_at=r.created_at,
                verification_status=r.verification_status,
                source_type=r.source_type,
                progress_status=payload.get("progress_status", media.get("progress", "unknown")),
                sources=[
                    {
                        k: s[k]
                        for k in (
                            "source_event_id",
                            "observed_at",
                            "evidence_kind",
                            "received_by_agent",
                        )
                    }
                    for s in sources[:6]
                ],
                source_count=len(sources),
                applicable=True,
                participants=payload.get("participants"),
                subject=payload.get("subject"),
                journeys=journeys,
                state_key=payload.get("state_key"),
                valid_from=valid[0],
                valid_to=valid[1],
                related=sorted(related[r.id])[:20],
                score=score,
            )
        )
    items.sort(
        key=lambda i: (i["score"], i["occurred_start"] or i["recorded_at"], i["record_id"]),
        reverse=True,
    )
    stop = q.offset + q.limit
    days = Counter(str(i["event_local_date"]) for i in items if i["event_local_date"])
    counts = Counter(i["progress_status"] for i in items)
    as_of = min(q.known_at or datetime.now(UTC), datetime.now(UTC))
    completed = [
        i
        for i in items
        if i["progress_status"] == "reported_complete"
        and i["verification_status"] == "confirmed"
        and i["occurred_start"]
        and i["occurred_start"] <= as_of
        and i["sources"]
        and all(s["evidence_kind"] == "user_reported" for s in i["sources"])
        and i["source_count"] == len(i["sources"])
    ]
    prompts: list[dict[str, Any]] = []
    completed_ids = {c["record_id"] for c in completed}
    for i in items:
        if len(prompts) >= 3:
            break
        if (
            not (set(i["related"]) & completed_ids)
            and i["progress_status"] in {"blocked", "in_progress"}
            and i["verification_status"] == "confirmed"
        ):
            prompts.append(
                dict(
                    record_id=i["record_id"],
                    version=i["version"],
                    suggestion="這件事後來有進展嗎？可以補記後續或標示已取消。",
                )
            )
    growth: list[dict[str, Any]] = []
    # Count only explicit self reports. Do not treat repeated statements as unique achievements.
    for journey, count in Counter(
        j for item in completed for j in set(item["journeys"])
    ).most_common(5):
        reports = sorted(
            (i for i in completed if journey in i["journeys"]),
            key=lambda i: i["occurred_start"],
            reverse=True,
        )
        growth.append(
            dict(
                journey=journey,
                reports=count,
                evidence=[
                    {"record_id": r["record_id"], "version": r["version"]} for r in reports[:3]
                ],
                first=reports[-1]["occurred_start"],
                latest=reports[0]["occurred_start"],
            )
        )
    return dict(
        dense_query=bool(vector_query),
        growth=growth,
        items=items[q.offset : stop],
        total=len(items),
        next_offset=stop if stop < len(items) else None,
        truncated_scan=partial,
        coverage="scan_limit" if partial else "visible_records_only",
        unknown_date_matches=unknown,
        ambiguous_states=conflicts,
        day_counts=dict(sorted(days.items())[:366]),
        day_counts_truncated=len(days) > 366,
        domains=dict(Counter(i["domain"] for i in items).most_common(30)),
        progress=dict(counts),
        reported_completions=len(completed),
        suggestions=prompts,
        derived=True,
        links_available=q.known_at is None,
        chatgpt_capture="not_connected",
    )
