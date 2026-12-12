from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from memory_core.api.deps import ClientDep, RequestIdDep, SessionDep, require_scopes
from memory_core.services import attachments

router = APIRouter(tags=["attachments"])
Reader = Annotated[ClientDep, Depends(require_scopes("records:read", "attachments:read"))]
Writer = Annotated[
    ClientDep, Depends(require_scopes("records:read", "records:write", "attachments:write"))
]
Version = Annotated[int, Query(ge=1)]


@router.post("/records/{record_id}/attachments")
async def upload(
    record_id: str,
    version: Version,
    filename: Annotated[str, Query(min_length=1, max_length=240)],
    request: Request,
    session: SessionDep,
    principal: Writer,
    request_id: RequestIdDep,
) -> dict[str, Any]:
    if request.headers.get("content-type") != "application/octet-stream":
        raise HTTPException(415, "Expected application/octet-stream")
    data = bytearray()
    async for part in request.stream():
        if len(data) + len(part) > attachments.MAX_BYTES:
            raise HTTPException(413, "Attachment exceeds limit")
        data.extend(part)
    return await run_in_threadpool(
        attachments.attach,
        session,
        principal,
        record_id,
        version,
        filename,
        bytes(data),
        request_id,
    )


@router.get("/records/{record_id}/attachments")
def listing(
    record_id: str, version: Version, session: SessionDep, principal: Reader
) -> list[dict[str, Any]]:
    return attachments.list_for(session, principal, record_id, version)


@router.get("/attachments/{attachment_id}")
def fetch(attachment_id: str, session: SessionDep, principal: Reader) -> Response:
    return Response(
        attachments.download(session, principal, attachment_id),
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )
