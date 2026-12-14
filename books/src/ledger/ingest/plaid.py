"""Plaid transactions/sync. Upserts by transaction id and folds pending rows into the posted id."""

from __future__ import annotations

from datetime import date, datetime
from typing import Callable

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.engine import categorize_txn
from ledger.config import Settings, plaid_host, token_for
from ledger.errors import BooksError
from ledger.models import Entity, PlaidCursor, RawTxn, SourceAccount
from ledger.money import parse_dollars

Transport = Callable[[str, dict], dict]

TOKEN_ENVS = ("PLAID_ACCESS_TOKEN_WELLS_FARGO", "PLAID_ACCESS_TOKEN_AMEX")


def _parse_date(value: str | None) -> date | None:
    if not value:
        return None
    return datetime.strptime(value[:10], "%Y-%m-%d").date()


def _cents(amount) -> int:
    # Plaid JSON numbers arrive as int or float. Format to cents, then parse.
    if isinstance(amount, bool) or amount is None:
        raise BooksError("Plaid amount is missing")
    if isinstance(amount, int):
        return parse_dollars(f"{amount}.00")
    if isinstance(amount, float):
        return parse_dollars(f"{amount:.2f}")
    return parse_dollars(amount)


class PlaidClient:
    def __init__(self, settings: Settings, transport: Transport | None = None):
        self.settings = settings
        self._transport = transport

    def _post(self, path: str, body: dict) -> dict:
        if not self.settings.plaid_client_id or not self.settings.plaid_secret:
            raise BooksError("PLAID_CLIENT_ID and PLAID_SECRET are required")
        payload = {
            "client_id": self.settings.plaid_client_id,
            "secret": self.settings.plaid_secret,
            **body,
        }
        if self._transport is not None:
            return self._transport(path, payload)
        url = plaid_host(self.settings.plaid_env) + path
        response = httpx.post(url, json=payload, timeout=60.0)
        if response.status_code >= 400:
            raise BooksError(f"Plaid {path} failed with HTTP {response.status_code}")
        return response.json()

    def transactions_sync(self, access_token: str, cursor: str) -> dict:
        return self._post(
            "/transactions/sync",
            {"access_token": access_token, "cursor": cursor or "", "count": 500},
        )

    def exchange_public_token(self, public_token: str) -> dict:
        data = self._post("/item/public_token/exchange", {"public_token": public_token})
        return {
            "access_token": data.get("access_token"),
            "item_id": data.get("item_id"),
        }


def _source_for_plaid(
    session: Session, entity_id: int, plaid_account_id: str, mask: str | None
) -> SourceAccount | None:
    by_id = session.scalar(
        select(SourceAccount).where(
            SourceAccount.entity_id == entity_id,
            SourceAccount.plaid_account_id == plaid_account_id,
        )
    )
    if by_id is not None:
        return by_id
    if not mask:
        return None
    row = session.scalar(
        select(SourceAccount).where(
            SourceAccount.entity_id == entity_id,
            SourceAccount.mask == mask,
            SourceAccount.in_scope.is_(True),
        )
    )
    if row is not None and not row.plaid_account_id:
        row.plaid_account_id = plaid_account_id
        session.flush()
    return row


def _remember_accounts(session: Session, entity_id: int, accounts: list[dict]) -> None:
    for account in accounts:
        mask = (account.get("mask") or "")[-4:]
        plaid_id = account.get("account_id") or ""
        if not plaid_id:
            continue
        _source_for_plaid(session, entity_id, plaid_id, mask or None)


def upsert_plaid_txn(
    session: Session,
    *,
    entity_id: int,
    source: SourceAccount,
    txn: dict,
    sync_start: date | None,
) -> RawTxn | None:
    plaid_id = txn.get("transaction_id") or ""
    if not plaid_id:
        return None
    posted_on = _parse_date(txn.get("date"))
    authorized_on = _parse_date(txn.get("authorized_date"))
    anchor = posted_on or authorized_on
    if sync_start and anchor and anchor < sync_start:
        return None
    pending = bool(txn.get("pending"))
    amount = _cents(txn.get("amount") or 0)
    name = (txn.get("name") or "")[:300]
    merchant = (txn.get("merchant_name") or name)[:300]
    description = (txn.get("original_description") or txn.get("name") or "")[:2000]
    pending_id = txn.get("pending_transaction_id") or None

    existing = session.scalar(
        select(RawTxn).where(RawTxn.entity_id == entity_id, RawTxn.plaid_txn_id == plaid_id)
    )
    prior = None
    if existing is None and pending_id:
        prior = session.scalar(
            select(RawTxn).where(
                RawTxn.entity_id == entity_id, RawTxn.plaid_txn_id == pending_id
            )
        )
    row = existing or prior
    if row is None:
        row = RawTxn(
            entity_id=entity_id,
            source_account_id=source.id,
            plaid_txn_id=plaid_id,
            amount_cents=amount,
            status="pending" if pending else "unreviewed",
        )
        session.add(row)
    elif row.status == "posted" and row.amount_cents != amount:
        row.conflict_note = "Plaid amount changed after posting. The journal was left as-is."
        row.status = "conflict"
        row.amount_cents = amount
        row.pending = pending
        session.flush()
        return row
    else:
        if prior is not None and existing is None:
            row.plaid_txn_id = plaid_id
            row.pending_plaid_id = pending_id
            if row.status == "pending":
                row.status = "unreviewed"
    row.source_account_id = source.id
    row.posted_on = posted_on
    row.authorized_on = authorized_on
    row.amount_cents = amount
    row.name = name
    row.merchant = merchant
    row.description = description
    row.pending = pending
    if pending:
        row.status = "pending"
    elif row.status == "pending":
        row.status = "unreviewed"
    session.flush()
    return row


def mark_removed(session: Session, entity_id: int, removed: list[dict]) -> int:
    count = 0
    for item in removed:
        plaid_id = item.get("transaction_id") or ""
        if not plaid_id:
            continue
        row = session.scalar(
            select(RawTxn).where(RawTxn.entity_id == entity_id, RawTxn.plaid_txn_id == plaid_id)
        )
        if row is None or row.status in {"posted", "matched", "conflict"}:
            continue
        row.status = "removed"
        row.pending = False
        count += 1
    session.flush()
    return count


def sync_token(
    session: Session,
    entity: Entity,
    client: PlaidClient,
    token_env: str,
    settings: Settings,
) -> dict:
    access_token = token_for(token_env)
    if not access_token:
        return {"token_env": token_env, "skipped": "unset", "added": 0}
    cursor_row = session.scalar(
        select(PlaidCursor).where(
            PlaidCursor.entity_id == entity.id, PlaidCursor.token_env == token_env
        )
    )
    if cursor_row is None:
        cursor_row = PlaidCursor(entity_id=entity.id, token_env=token_env, cursor="")
        session.add(cursor_row)
        session.flush()
    added = 0
    updated = 0
    removed = 0
    cursor = cursor_row.cursor or ""
    while True:
        page = client.transactions_sync(access_token, cursor)
        _remember_accounts(session, entity.id, page.get("accounts") or [])
        for txn in list(page.get("added") or []) + list(page.get("modified") or []):
            account_id = txn.get("account_id") or ""
            mask = None
            for account in page.get("accounts") or []:
                if account.get("account_id") == account_id:
                    mask = (account.get("mask") or "")[-4:]
            source = _source_for_plaid(session, entity.id, account_id, mask)
            if source is None or not source.in_scope:
                continue
            before = session.scalar(
                select(RawTxn.id).where(
                    RawTxn.entity_id == entity.id,
                    RawTxn.plaid_txn_id == txn.get("transaction_id"),
                )
            )
            row = upsert_plaid_txn(
                session,
                entity_id=entity.id,
                source=source,
                txn=txn,
                sync_start=settings.plaid_sync_start,
            )
            if row is None:
                continue
            if before is None:
                added += 1
            else:
                updated += 1
            if row.status not in {"posted", "matched", "ignored", "removed", "conflict"}:
                categorize_txn(session, row, settings)
        removed += mark_removed(session, entity.id, page.get("removed") or [])
        cursor = page.get("next_cursor") or cursor
        if not page.get("has_more"):
            break
    cursor_row.cursor = cursor
    session.flush()
    return {
        "token_env": token_env,
        "added": added,
        "updated": updated,
        "removed": removed,
    }


def sync_all(session: Session, entity: Entity, client: PlaidClient, settings: Settings) -> list[dict]:
    return [sync_token(session, entity, client, name, settings) for name in TOKEN_ENVS]
