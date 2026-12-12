from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import AwareDatetime

from memory_core.api.deps import ClientDep, RequestIdDep, SessionDep, require_scopes
from memory_core.errors import AuthorizationError
from memory_core.record_schemas.experience import ExperienceRelation, Formation
from memory_core.services import experiences

router = APIRouter(prefix="/experiences", tags=["experiences"])
Appender = Annotated[ClientDep, Depends(require_scopes("experience:append"))]
Reader = Annotated[ClientDep, Depends(require_scopes("records:read"))]
Writer = Annotated[ClientDep, Depends(require_scopes("records:write"))]


@router.get("/status")
def status(
    request: Request, principal: ClientDep, include_own_grants: bool = False
) -> dict[str, Any]:
    if not (
        principal.has_scope("records:read")
        or principal.require("history:read", "experience:append")
    ):
        raise AuthorizationError("Status requires history reader and appender or records reader")
    grants = request.app.state.settings.experience_grants
    result: dict[str, Any] = dict(
        contract="personal_experience.v1",
        capture_scope_count=len(grants),
        manual_mode="candidate_review",
        chatgpt_capture="not_connected",
    )
    if include_own_grants:
        result.update(
            client_name=principal.name,
            scopes=sorted(principal.scopes),
            grants=[g.model_dump(mode="json") for g in grants if g.client_name == principal.name],
        )
    return result


@router.post("/formations")
def form(
    job: Formation,
    request: Request,
    session: SessionDep,
    principal: Appender,
    request_id: RequestIdDep,
) -> dict[str, Any]:
    result = experiences.form(
        session, principal, job, request.app.state.settings.experience_grants, request_id
    )
    session.commit()
    return result


@router.get("/formations/{operation_id}")
def receipt(operation_id: UUID, session: SessionDep, principal: Appender) -> dict[str, Any]:
    return experiences.receipt(session, principal, operation_id)


@router.delete("/sources/{source_id}", status_code=204)
def exclude(
    source_id: str, session: SessionDep, principal: Writer, request_id: RequestIdDep
) -> Response:
    experiences.exclude(session, principal, source_id, request_id)
    session.commit()
    return Response(status_code=204)


@router.get("/timeline")
def timeline(
    session: SessionDep,
    principal: Reader,
    role: str,
    project: str = "",
    topic: str = "",
    profile_only: bool = False,
    start: AwareDatetime | None = None,
    end: AwareDatetime | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict[str, Any]:
    return experiences.timeline(
        session,
        principal,
        role,
        project,
        topic,
        start,
        end,
        limit,
        offset,
        profile_only=profile_only,
    )


@router.post("/{original_id}/relations")
def relate(
    original_id: str,
    change: ExperienceRelation,
    session: SessionDep,
    principal: Writer,
    request_id: RequestIdDep,
) -> dict[str, Any]:
    result = experiences.relate(session, principal, original_id, change, request_id)
    session.commit()
    return result
