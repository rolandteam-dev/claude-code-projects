"""Merchant text used for rules and history. Digits that look like store numbers are dropped from the key only."""

from __future__ import annotations

import re

_NON_ALNUM = re.compile(r"[^A-Z0-9]+")
_LONG_NUM = re.compile(r"\b\d{3,}\b")
_SPACE = re.compile(r"\s+")


def normalize_text(*parts: str | None) -> str:
    raw = " ".join(part or "" for part in parts).upper().replace("&", " AND ")
    cleaned = _NON_ALNUM.sub(" ", raw)
    return _SPACE.sub(" ", cleaned).strip()


def merchant_key(merchant: str | None, name: str | None = None) -> str:
    base = normalize_text(merchant or name or "")
    base = _LONG_NUM.sub(" ", base)
    return _SPACE.sub(" ", base).strip()
