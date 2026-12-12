"""Source-bound personal experience contract, independent of review/verification status."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

Identifier = Annotated[str, Field(min_length=1, max_length=180)]
EvidenceKind = Literal["user_reported", "tool_observed", "assistant_claim", "inference"]
Progress = Literal["unknown", "planned", "in_progress", "reported_complete", "blocked", "cancelled"]
Relation = Literal["same_event", "advances", "corrects", "disputes"]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ExperienceGrant(Contract):
    grant_id: UUID
    client_name: Identifier
    character_id: Identifier
    project_id: str
    since: AwareDatetime
    allowed_relations: list[Relation] = Field(default_factory=list)


class Source(Contract):
    source_event_id: Identifier
    history_id: Identifier
    turn_id: Identifier
    received_by_agent: Identifier
    project_id: str
    observed_at: AwareDatetime
    reported_by: Literal["user", "assistant", "tool", "analysis"]
    evidence_kind: EvidenceKind

    @model_validator(mode="after")
    def validate_speaker(self) -> "Source":
        kinds = {
            "user": "user_reported",
            "assistant": "assistant_claim",
            "tool": "tool_observed",
            "analysis": "inference",
        }
        if kinds[self.reported_by] != self.evidence_kind:
            raise ValueError("Speaker and evidence kind disagree")
        return self


class ExperiencePayload(Contract):
    subject: Identifier
    participants: list[Identifier] | None
    applies_to_roles: list[Identifier]
    progress_status: Progress
    sources: list[Source] = Field(min_length=1)
    topic: str = ""
    state_key: Identifier | None = None
    journeys: list[Identifier] = Field(default_factory=list, max_length=20)
    valid_from: AwareDatetime | None = None
    valid_to: AwareDatetime | None = None
    advances_ref: str | None = None

    @model_validator(mode="after")
    def check_source_scope(self) -> "ExperiencePayload":
        if self.valid_to and (not self.valid_from or self.valid_to <= self.valid_from):
            raise ValueError("Invalid state validity range")
        if len({s.project_id for s in self.sources}) != 1:
            raise ValueError("Sources must share the same project visibility")
        if len({s.source_event_id for s in self.sources}) != len(self.sources):
            raise ValueError("Every source identity must be distinct")
        return self


class Finding(Contract):
    title: Annotated[str, Field(min_length=1, max_length=300)]
    kind: Literal["event", "decision", "state", "reflection"] = "event"
    subject: Identifier
    participants: list[Identifier] | None
    applies_to_roles: list[Identifier] = Field(default_factory=list)
    progress_status: Progress = "unknown"
    occurred_start: AwareDatetime | None = None
    occurred_end: AwareDatetime | None = None
    date_precision: Literal["exact", "day", "month", "year", "approximate", "unknown"] = "unknown"
    topic: str = ""
    state_key: Identifier | None = None
    journeys: list[Identifier] = Field(default_factory=list, max_length=20)
    valid_from: AwareDatetime | None = None


class SourceRelation(Contract):
    relation: Relation
    target_id: UUID
    expected_version: int = Field(ge=1)


class Formation(Contract):
    grant_id: UUID
    operation_id: UUID
    formation_revision: int = Field(ge=1)
    source: Source
    findings: list[Finding]
    relation: SourceRelation | None = None


class ExperienceRelation(Contract):
    relation: Relation
    original_version: int = Field(ge=1)
    incoming_record_id: Identifier
    incoming_version: int = Field(ge=1)
    reason: Identifier
