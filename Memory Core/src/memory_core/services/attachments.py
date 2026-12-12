"""Immutable, content-addressed bytes linked to a specific visible record version."""

import hashlib
from pathlib import PureWindowsPath
from typing import Any

from sqlalchemy import select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from memory_core.errors import NotFoundError, OperationError, VersionConflictError
from memory_core.models import Attachment, AttachmentBlob
from memory_core.security import ClientPrincipal
from memory_core.services.audit import add_audit_event
from memory_core.services.records import get_record
from memory_core.services.revisions import get_record_revision_snapshot

MAX_BYTES = 32 * 1024 * 1024


def metadata(row: Attachment) -> dict[str, Any]:
    return dict(
        id=row.id,
        record_id=row.record_id,
        version=row.revision_no,
        filename=row.original_filename,
        sha256=row.content_hash,
        size=row.size_bytes,
        created_at=row.created_at,
    )


def attach(
    session: Session,
    principal: ClientPrincipal,
    record_id: str,
    version: int,
    filename: str,
    data: bytes,
    request_id: str | None,
) -> dict[str, Any]:
    path = PureWindowsPath(filename)
    if (
        not data
        or len(data) > MAX_BYTES
        or path.name != filename
        or ":" in filename
        or any(ord(c) < 32 for c in filename)
        or filename.rstrip(" .") != filename
        or path.is_reserved()
    ):
        raise OperationError("Invalid attachment size or filename")
    digest = hashlib.sha256(data).hexdigest()
    # Reserve the writer before checking the revision. Any refusal rolls back this blob.
    session.execute(
        insert(AttachmentBlob).values(digest=digest, content=data).on_conflict_do_nothing()
    )
    record = get_record(
        session,
        record_id,
        allow_restricted=principal.require("restricted:read", "restricted:write"),
    )
    if record.version != version:
        raise VersionConflictError(version, record.version)
    row = session.scalar(
        select(Attachment).where(
            Attachment.record_id == record_id,
            Attachment.revision_no == version,
            Attachment.content_hash == digest,
        )
    )
    if row is None:
        row = Attachment(
            record_id=record_id,
            revision_no=version,
            original_filename=filename,
            content_hash=digest,
            stored_path="sha256:" + digest,
            mime_type="application/octet-stream",
            size_bytes=len(data),
            sensitivity=record.sensitivity,
        )
        session.add(row)
        session.flush()
        add_audit_event(
            session,
            principal,
            action="attachment.created",
            outcome="success",
            target_type="attachment",
            target_id=row.id,
            request_id=request_id,
            details={"record_id": record_id, "version": version, "bytes": len(data)},
        )
    session.commit()
    return metadata(row)


def list_for(
    session: Session, principal: ClientPrincipal, record_id: str, version: int
) -> list[dict[str, Any]]:
    allow = principal.has_scope("restricted:read")
    get_record(session, record_id, allow_restricted=allow)
    get_record_revision_snapshot(session, record_id, version, allow_restricted=allow)
    rows = session.scalars(
        select(Attachment)
        .where(Attachment.record_id == record_id, Attachment.revision_no == version)
        .order_by(Attachment.created_at)
    )
    return [metadata(row) for row in rows if allow or row.sensitivity != "restricted"]


def download(session: Session, principal: ClientPrincipal, attachment_id: str) -> bytes:
    row = session.get(Attachment, attachment_id)
    if row is None or not row.revision_no:
        raise NotFoundError("attachment")
    visible = list_for(session, principal, row.record_id, row.revision_no)
    if not any(item["id"] == row.id for item in visible):
        raise NotFoundError("attachment")
    blob = session.get(AttachmentBlob, row.content_hash)
    if (
        not blob
        or len(blob.content) != row.size_bytes
        or hashlib.sha256(blob.content).hexdigest() != row.content_hash
    ):
        raise OperationError("Attachment failed integrity check")
    return blob.content
