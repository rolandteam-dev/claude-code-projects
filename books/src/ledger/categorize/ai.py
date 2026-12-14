"""AI suggestions always land in the review queue. They never post."""

from __future__ import annotations

import json
import re

import httpx

from ledger.config import Settings


def suggest_account(
    settings: Settings,
    *,
    coa_lines: list[str],
    merchant: str,
    description: str,
    amount_cents: int,
    transport: httpx.Client | None = None,
) -> dict | None:
    if not settings.ai_api_key:
        return None
    prompt = {
        "merchant": merchant,
        "description": description[:500],
        "amount_cents": amount_cents,
        "accounts": coa_lines,
    }
    body = {
        "model": settings.ai_model,
        "max_tokens": 300,
        "messages": [
            {
                "role": "user",
                "content": (
                    "Pick one postable account code for this bank transaction. "
                    "Reply with JSON only: "
                    '{"account_code": "...", "confidence": 0.0, "rationale": "..."}. '
                    "confidence is between 0 and 1. If unsure, use exp.ask.\n"
                    + json.dumps(prompt)
                ),
            }
        ],
    }
    client = transport or httpx.Client(timeout=20.0)
    close = transport is None
    try:
        response = client.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": settings.ai_api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json=body,
        )
        response.raise_for_status()
        payload = response.json()
    finally:
        if close:
            client.close()
    text = ""
    for block in payload.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            text += block.get("text") or ""
    match = re.search(r"\{.*\}", text, re.DOTALL)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    confidence = parsed.get("confidence", 0)
    try:
        confidence_bps = int(float(confidence) * 10000)
    except (TypeError, ValueError):
        confidence_bps = 0
    # Cap AI confidence so a reviewer still has to confirm.
    confidence_bps = max(0, min(confidence_bps, 8000))
    return {
        "account_code": str(parsed.get("account_code") or "exp.ask"),
        "confidence_bps": confidence_bps,
        "rationale": str(parsed.get("rationale") or "AI suggestion")[:500],
    }
