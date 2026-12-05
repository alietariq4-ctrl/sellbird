"""Campaign data model."""

import json
from datetime import datetime, timezone

from typing import Any

from pydantic import BaseModel, Field


def _utcnow() -> datetime:
    """Naive UTC now (consistent with DB storage; avoids deprecated utcnow)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


DEFAULT_SCHEDULE: dict[str, Any] = {
    "days": ["mon", "tue", "wed", "thu", "fri"],
    "start_hour": "08:00",
    "end_hour": "18:00",
    "timezone": "America/New_York",
    "daily_limit": 40,
    "stop_on_reply": True,
    "text_only": False,
}


class EmailStep(BaseModel):
    step: int
    subject: str
    body: str
    delay_days: int = 0  # days after previous step
    subject_b: str = ""  # optional A/B variant B subject
    body_b: str = ""     # optional A/B variant B body


class Campaign(BaseModel):
    id: str
    name: str = ""
    channel: str = "email"  # email/linkedin
    instantly_campaign_id: str = ""
    sequence: list[EmailStep] = Field(default_factory=list)
    status: str = "draft"  # draft/active/paused/completed
    prospect_ids: list[str] = Field(default_factory=list)
    # Which copywriting framework this batch was written in ('' = built-in
    # shape). The Thompson sampler (sellbird/bandit.py) learns from outcomes.
    framework: str = ""
    target_tags: str = ""  # comma-separated target audience tags ('' = all writable)
    schedule: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=_utcnow)

    def sequence_json(self) -> str:
        return json.dumps([s.model_dump() for s in self.sequence])

    def schedule_json(self) -> str:
        merged = {**DEFAULT_SCHEDULE, **(self.schedule or {})}
        return json.dumps(merged)

    @classmethod
    def schedule_from_json(cls, data: str | None) -> dict[str, Any]:
        if not data:
            return dict(DEFAULT_SCHEDULE)
        try:
            parsed = json.loads(data)
            if isinstance(parsed, dict):
                return {**DEFAULT_SCHEDULE, **parsed}
        except (json.JSONDecodeError, TypeError):
            pass
        return dict(DEFAULT_SCHEDULE)

    @classmethod
    def sequence_from_json(cls, data: str | None) -> list[EmailStep]:
        """Parse a stored sequence; tolerates NULL/empty/corrupt JSON."""
        if not data:
            return []
        try:
            return [EmailStep(**s) for s in json.loads(data)]
        except (json.JSONDecodeError, TypeError):
            return []
