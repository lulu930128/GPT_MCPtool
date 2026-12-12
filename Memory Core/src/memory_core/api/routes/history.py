from typing import Any

from fastapi import APIRouter, Request

from memory_core.api.deps import ClientDep, SessionDep
from memory_core.history_contract import HistoryQuery, external_history
from memory_core.services.history import history

router = APIRouter(prefix="/history", tags=["history"])


@router.post("/query")
def query(
    body: HistoryQuery, request: Request, session: SessionDep, principal: ClientDep
) -> dict[str, Any]:
    settings = request.app.state.settings
    data = history(session, principal, body, settings.history_grants, settings.history_vectors)
    if body.external:
        data = external_history(data)
    return data
