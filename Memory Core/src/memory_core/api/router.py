from fastapi import APIRouter

from memory_core.api.routes import (
    admin,
    attachments,
    candidates,
    collections,
    duplicates,
    entities,
    experiences,
    history,
    overview,
    records,
    search,
    tags,
)

api_router = APIRouter(prefix="/api/v1")
api_router.include_router(records.router)
api_router.include_router(attachments.router)
api_router.include_router(experiences.router)
api_router.include_router(history.router)
api_router.include_router(entities.router)
api_router.include_router(tags.router)
api_router.include_router(candidates.router)
api_router.include_router(collections.router)
api_router.include_router(overview.router)
api_router.include_router(duplicates.router)
api_router.include_router(search.router)
api_router.include_router(admin.router)
