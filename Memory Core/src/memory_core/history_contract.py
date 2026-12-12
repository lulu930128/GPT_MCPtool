"""Read-only personal history contract. Grants belong to the authenticated client."""

import re
from datetime import date
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

Key = Annotated[str, Field(min_length=1, max_length=180)]


class HistoryGrant(BaseModel):
    model_config = ConfigDict(extra="forbid")
    client_name: Key
    role: str = ""
    project: str = ""
    domains: list[Key] = Field(min_length=1)
    external: bool = False
    proactive: bool = False
    reference: bool = True
    review: bool = False


class HistoryQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: str = Field("", max_length=180)
    project: str | None = Field(None, max_length=180)
    purpose: Literal["review", "reference", "anniversary"] = "review"
    external: bool = False
    domain: Key | None = None
    topic: Key | None = None
    journey: Key | None = None
    related_to: Key | None = None
    start: AwareDatetime | None = None
    end: AwareDatetime | None = None
    known_at: AwareDatetime | None = None
    effective_at: AwareDatetime | None = None
    on_day: date | None = None
    timezone: str = "Asia/Taipei"
    limit: int = Field(30, ge=1, le=100)
    offset: int = Field(0, ge=0)
    states_only: bool = False
    undated_only: bool = False
    anniversary_only: bool = False

    @model_validator(mode="after")
    def valid(self) -> "HistoryQuery":
        try:
            ZoneInfo(self.timezone)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError("Invalid timezone") from exc
        if self.start and self.end and self.start >= self.end:
            raise ValueError("Require start before end")
        if self.undated_only and (self.start or self.end or self.on_day or self.anniversary_only):
            raise ValueError("Undated query cannot have a date range")
        return self


_LOCAL = re.compile(r"(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\|/(?:home|Users)/)")


def external_history(value: Any) -> Any:
    """Mask the entire field, including local filenames, before model delivery."""
    if isinstance(value, str) and _LOCAL.search(value):
        return "[local path omitted]"
    if isinstance(value, dict):
        return {external_history(k): external_history(v) for k, v in value.items()}
    if isinstance(value, list):
        return [external_history(v) for v in value]
    return value
