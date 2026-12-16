"""Unified connection tester for B2B Lead Gen, Search, Enrichment, and Email Verifier APIs."""

from __future__ import annotations

import logging
import os

import httpx

logger = logging.getLogger("sellbird.lead_apis")

_TEST_TIMEOUT = httpx.Timeout(connect=8.0, read=12.0, write=8.0, pool=8.0)

LEAD_API_ENV_MAP: dict[str, str] = {
    "serper": "SERPER_API_KEY",
    "exa": "EXA_API_KEY",
    "brave": "BRAVE_API_KEY",
    "google_places": "GOOGLE_PLACES_API_KEY",
    "apollo": "APOLLO_API_KEY",
    "hunter": "HUNTER_API_KEY",
    "prospeo": "PROSPEO_API_KEY",
    "millionverifier": "MILLIONVERIFIER_API_KEY",
    "tavily": "TAVILY_API_KEY",
    "firecrawl": "FIRECRAWL_API_KEY",
    "reoon": "REOON_API_KEY",
    "zerobounce": "ZEROBOUNCE_API_KEY",
}


def _redact_secret(err: object, secret: str) -> str:
    msg = str(err or "")
    if secret:
        msg = msg.replace(secret, "***")
    return msg[:220]


async def test_lead_api(
    service: str,
    api_key: str = "",
    *,
    env_map: dict[str, str] | None = None,
    allow_env_fallback: bool = True,
) -> dict:
    """Validate an API key against its live endpoint with clear, secret-safe diagnostics."""
    svc = (service or "").strip().lower()
    env_var = LEAD_API_ENV_MAP.get(svc)
    if not env_var:
        return {"success": False, "service": svc, "message": f"Unsupported lead API {svc!r}."}

    key = (
        (api_key or "").strip()
        or str((env_map or {}).get(env_var) or "").strip()
        or (str(os.getenv(env_var) or "").strip() if allow_env_fallback else "")
    )
    if not key:
        return {
            "success": False,
            "service": svc,
            "message": f"No {env_var} provided or saved yet.",
        }

    try:
        async with httpx.AsyncClient(timeout=_TEST_TIMEOUT) as client:
            if svc == "serper":
                r = await client.post(
                    "https://google.serper.dev/search",
                    headers={"X-API-KEY": key, "Content-Type": "application/json"},
                    json={"q": "software company", "num": 1},
                )
            elif svc == "exa":
                r = await client.post(
                    "https://api.exa.ai/search",
                    headers={"x-api-key": key, "Content-Type": "application/json"},
                    json={"query": "B2B SaaS platform", "numResults": 1},
                )
            elif svc == "brave":
                r = await client.get(
                    "https://api.search.brave.com/res/v1/web/search",
                    headers={"X-Subscription-Token": key, "Accept": "application/json"},
                    params={"q": "b2b software", "count": 1},
                )
            elif svc == "google_places":
                r = await client.post(
                    "https://places.googleapis.com/v1/places:searchText",
                    headers={
                        "X-Goog-Api-Key": key,
                        "X-Goog-FieldMask": "places.displayName,places.websiteUri",
                        "Content-Type": "application/json",
                    },
                    json={"textQuery": "dental clinic Austin TX", "maxResultCount": 1},
                )
            elif svc == "apollo":
                r = await client.post(
                    "https://api.apollo.io/api/v1/mixed_companies/search",
                    headers={"X-Api-Key": key, "Content-Type": "application/json"},
                    json={"q_organization_name": "Stripe", "page": 1, "per_page": 1},
                )
            elif svc == "hunter":
                r = await client.get(
                    "https://api.hunter.io/v2/account",
                    headers={"X-API-KEY": key},
                )
            elif svc == "prospeo":
                r = await client.post(
                    "https://api.prospeo.io/account-information",
                    headers={"X-KEY": key, "Content-Type": "application/json"},
                    json={},
                )
            elif svc == "millionverifier":
                r = await client.get(
                    "https://api.millionverifier.com/api/v3/credits",
                    params={"api": key},
                )
            elif svc == "tavily":
                r = await client.post(
                    "https://api.tavily.com/search",
                    headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                    json={"api_key": key, "query": "test", "max_results": 1},
                )
            elif svc == "firecrawl":
                r = await client.post(
                    "https://api.firecrawl.dev/v2/search",
                    headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                    json={"query": "software", "limit": 1},
                )
            elif svc == "reoon":
                r = await client.get(
                    "https://emailverifier.reoon.com/api/v1/check-account-balance/",
                    params={"key": key},
                )
            else:  # zerobounce
                r = await client.get(
                    "https://api.zerobounce.net/v2/getcredits",
                    params={"api_key": key},
                )
    except httpx.HTTPError as exc:
        return {
            "success": False,
            "service": svc,
            "message": f"{svc} connection failed: {_redact_secret(exc, key)}",
        }

    if r.status_code in (401, 403):
        return {
            "success": False,
            "service": svc,
            "status_code": r.status_code,
            "message": f"{svc} rejected API key (HTTP {r.status_code}).",
        }
    if r.status_code == 402 or r.status_code == 429:
        return {
            "success": False,
            "service": svc,
            "status_code": r.status_code,
            "message": f"{svc} key authenticated but credits/quota exceeded (HTTP {r.status_code}).",
        }
    if r.status_code >= 400:
        return {
            "success": False,
            "service": svc,
            "status_code": r.status_code,
            "message": f"{svc} returned HTTP {r.status_code}.",
        }

    detail = f"{svc} connected (HTTP {r.status_code})."
    try:
        payload = r.json()
        if isinstance(payload, dict):
            if svc == "zerobounce" and payload.get("Credits") is not None:
                detail = f"ZeroBounce connected ({payload['Credits']} credits)."
            elif svc == "reoon" and payload.get("remaining_daily_credits") is not None:
                detail = f"Reoon connected ({payload['remaining_daily_credits']} daily credits)."
            elif svc == "millionverifier" and payload.get("credits") is not None:
                detail = f"MillionVerifier connected ({payload['credits']} credits)."
            elif svc == "hunter":
                calls = ((payload.get("data") or {}).get("requests") or {}).get("verifications") or {}
                if calls.get("available") is not None:
                    detail = f"Hunter connected ({calls.get('used', 0)}/{calls.get('available')} checks used)."
    except ValueError:
        pass

    return {"success": True, "service": svc, "status_code": r.status_code, "message": detail}
