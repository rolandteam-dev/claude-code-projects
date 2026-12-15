"""Environment-only settings. This module never reads secret files from git."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import date

from ledger.categorize.normalize import normalize_text


def _flag(name: str) -> bool:
    return os.environ.get(name, "").strip() == "1"


def _date(name: str, default: str | None) -> date | None:
    raw = os.environ.get(name, default if default is not None else "")
    if raw is None:
        return None
    raw = raw.strip()
    if not raw:
        return None
    year, month, day = raw.split("-")
    return date(int(year), int(month), int(day))


@dataclass(frozen=True)
class Settings:
    database_url: str | None
    plaid_client_id: str | None
    plaid_secret: str | None
    plaid_env: str
    plaid_sync_start: date | None
    gusto_payee_map: dict[str, str]
    ai_api_key: str | None
    ai_model: str
    drive_folder_id: str | None
    service_account_json: str | None
    api_token: str | None
    allow_demo: bool
    pnl_target: str | None
    app_base_url: str | None


def load_settings() -> Settings:
    raw_map = os.environ.get("GUSTO_PAYEE_MAP", "").strip()
    payee_map: dict[str, str] = {}
    if raw_map:
        parsed = json.loads(raw_map)
        if not isinstance(parsed, dict):
            raise ValueError("GUSTO_PAYEE_MAP must be a JSON object")
        payee_map = {normalize_text(str(k)): str(v) for k, v in parsed.items()}
    return Settings(
        database_url=os.environ.get("DATABASE_URL") or None,
        plaid_client_id=os.environ.get("PLAID_CLIENT_ID") or None,
        plaid_secret=os.environ.get("PLAID_SECRET") or None,
        plaid_env=(os.environ.get("PLAID_ENV") or "sandbox").strip().lower(),
        plaid_sync_start=_date("PLAID_SYNC_START", "2026-08-01"),
        gusto_payee_map=payee_map,
        ai_api_key=os.environ.get("AI_API_KEY") or None,
        ai_model=(os.environ.get("AI_MODEL") or "claude-sonnet-4-5").strip(),
        drive_folder_id=os.environ.get("DRIVE_REPORTS_FOLDER_ID") or None,
        service_account_json=os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON") or None,
        api_token=os.environ.get("BOOKS_API_TOKEN") or None,
        allow_demo=_flag("BOOKS_ALLOW_DEMO"),
        pnl_target=os.environ.get("BOOKS_PNL_TARGET") or None,
        app_base_url=os.environ.get("APP_BASE_URL") or None,
    )


def plaid_host(env: str) -> str:
    hosts = {
        "sandbox": "https://sandbox.plaid.com",
        "development": "https://development.plaid.com",
        "production": "https://production.plaid.com",
    }
    if env not in hosts:
        raise ValueError("PLAID_ENV must be sandbox, development, or production")
    return hosts[env]


def token_for(env_name: str) -> str | None:
    value = os.environ.get(env_name, "").strip()
    return value or None
