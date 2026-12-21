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


_WEAK_TOKENS = frozenset(
    {
        "ACH",
        "AND",
        "CARD",
        "CHECK",
        "COM",
        "CREDIT",
        "DEBIT",
        "DES",
        "FOR",
        "FROM",
        "INC",
        "INDN",
        "LLC",
        "PAYMENT",
        "POS",
        "PURCHASE",
        "AUTHORIZED",
        "THE",
        "USA",
        "WWW",
        "AL",
        "AK",
        "AZ",
        "AR",
        "CA",
        "CO",
        "CT",
        "DC",
        "DE",
        "FL",
        "GA",
        "HI",
        "IA",
        "ID",
        "IL",
        "IN",
        "KS",
        "KY",
        "LA",
        "MA",
        "MD",
        "ME",
        "MI",
        "MN",
        "MO",
        "MS",
        "MT",
        "NC",
        "ND",
        "NE",
        "NH",
        "NJ",
        "NM",
        "NV",
        "NY",
        "OH",
        "OK",
        "OR",
        "PA",
        "PR",
        "RI",
        "SC",
        "SD",
        "TN",
        "TX",
        "UT",
        "VA",
        "VT",
        "WA",
        "WI",
        "WV",
        "WY",
    }
)


def distinctive_tokens(key: str) -> set[str]:
    tokens: set[str] = set()
    for token in (key or "").split():
        if len(token) < 4 or token in _WEAK_TOKENS or token.isdigit() or token.startswith("XXXX"):
            continue
        tokens.add(token)
    return tokens


def merchant_keys_match(left: str, right: str) -> bool:
    """True when two merchant keys refer to the same vendor without being identical."""
    a = (left or "").strip()
    b = (right or "").strip()
    if not a or not b:
        return False
    if a == b:
        return True
    padded_a = f" {a} "
    padded_b = f" {b} "
    if padded_a in padded_b or padded_b in padded_a:
        shorter = a if len(a) <= len(b) else b
        return bool(distinctive_tokens(shorter)) or (
            len(shorter) >= 4 and shorter not in _WEAK_TOKENS
        )
    left_tokens = distinctive_tokens(a)
    right_tokens = distinctive_tokens(b)
    if not left_tokens or not right_tokens:
        return False
    return left_tokens <= right_tokens or right_tokens <= left_tokens
