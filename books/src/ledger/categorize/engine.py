"""Decide a category, then post only when a rule or history match is allowed to."""

from __future__ import annotations

import re
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.ai import suggest_account
from ledger.categorize.normalize import merchant_key, merchant_keys_match, normalize_text
from ledger.coa import ASK_CODES, EQUITY_SECTION, MASK_TO_CODE
from ledger.config import Settings, load_settings
from ledger.errors import BooksError
from ledger.models import Account, JournalEntry, RawTxn, Rule, Suggestion
from ledger.periods import month_key
from ledger.posting.journal import lines_for_bank_offset, post_entry, require_code
from ledger.seed import account_by_code

_FINAL = {"posted", "matched", "ignored", "removed", "conflict"}


@dataclass
class Decision:
    account_code: str | None
    auto_post: bool
    confidence_bps: int
    rationale: str
    source: str
    kind: str
    parity_exception: bool = False
    status: str = "suggested"


def auto_post_allowed(account: Account | None) -> bool:
    if account is None or not account.postable or not account.active:
        return False
    if account.code in ASK_CODES or account.report_section == EQUITY_SECTION:
        return False
    return True


def _special(text: str, source_mask: str) -> Decision | None:
    if "REVENUE SHARE" in text:
        return None
    if "LPT REALTY" in text:
        return Decision(
            account_code=None,
            auto_post=False,
            confidence_bps=9000,
            rationale="LPT commission deposit. Match it to a closing; do not book it as plain income.",
            source="rule",
            kind="commission",
            status="needs_closing",
        )
    if source_mask == "6641" and "GUSTO" in text:
        return Decision(
            account_code=None,
            auto_post=False,
            confidence_bps=9000,
            rationale=(
                "Gusto cash movement on the payroll account. Import the Gusto CSV so "
                "wages, taxes, and fees are journaled once, then ignore this bank line."
            ),
            source="rule",
            kind="payroll_cash",
            status="suggested",
        )
    if "SCHWAB" in text:
        return Decision(
            account_code="eq.dist.schwab",
            auto_post=False,
            confidence_bps=8000,
            rationale="Schwab transfer is a distribution. Confirm before posting to equity.",
            source="rule",
            kind="equity",
        )
    if "PERSONAL CARD" in text or "AMEX PERSONAL" in text:
        return Decision(
            account_code="eq.personal",
            auto_post=False,
            confidence_bps=7000,
            rationale="Personal card payment posts to Ownership Personal Expense. Confirm before posting.",
            source="rule",
            kind="equity",
        )
    if re.search(r"\bAMEX\b|AMERICAN EXPRESS", text) and re.search(
        r"PAYMENT|EPAY|ACH PMT|THANK YOU", text
    ):
        return Decision(
            account_code="bs.cc.amex",
            auto_post=False,
            confidence_bps=8000,
            rationale="Card payment reduces the AMEX liability. Confirm the transfer.",
            source="rule",
            kind="transfer",
        )
    if re.search(r"ONLINE TRANSFER|TRANSFER TO|TRANSFER FROM|\bXFER\b", text):
        for mask, code in MASK_TO_CODE.items():
            if mask != source_mask and mask in text and not mask.startswith("2009"):
                if code == "bs.cc.amex":
                    continue
                return Decision(
                    account_code=code,
                    auto_post=True,
                    confidence_bps=10000,
                    rationale=f"Transfer to own account {mask}.",
                    source="rule",
                    kind="transfer",
                )
        return Decision(
            account_code=None,
            auto_post=False,
            confidence_bps=5000,
            rationale="Transfer between accounts. Pick the offset account.",
            source="rule",
            kind="transfer",
        )
    return None


def _match_rules(session: Session, entity_id: int, text: str, key: str) -> Rule | None:
    if key:
        keyed = session.scalar(
            select(Rule).where(
                Rule.entity_id == entity_id,
                Rule.active.is_(True),
                Rule.source == "rule",
                Rule.merchant_key == key,
            )
        )
        if keyed is not None and keyed.account_id:
            return keyed
    rules = session.scalars(
        select(Rule)
        .where(
            Rule.entity_id == entity_id,
            Rule.active.is_(True),
            Rule.source == "rule",
            Rule.merchant_key.is_(None),
        )
        .order_by(Rule.priority.asc(), Rule.id.asc())
    )
    for rule in rules:
        if rule.pattern and re.search(rule.pattern, text):
            return rule
    return None


def _history_rules(session: Session, entity_id: int) -> list[Rule]:
    return list(
        session.scalars(
            select(Rule)
            .where(
                Rule.entity_id == entity_id,
                Rule.active.is_(True),
                Rule.source == "history",
                Rule.account_id.is_not(None),
            )
            .order_by(Rule.hits.desc(), Rule.id.asc())
        )
    )


def _match_history(session: Session, entity_id: int, key: str) -> tuple[Rule | None, bool]:
    """Return (rule, conflict). Exact keys win; fuzzy hits must agree on one account."""
    if not key:
        return None, False
    rules = _history_rules(session, entity_id)
    exact = [rule for rule in rules if rule.merchant_key == key]
    if exact:
        accounts = {rule.account_id for rule in exact}
        if len(accounts) > 1:
            return None, True
        return exact[0], False
    matches = [
        rule
        for rule in rules
        if rule.merchant_key and merchant_keys_match(key, rule.merchant_key)
    ]
    if not matches:
        return None, False
    accounts = {rule.account_id for rule in matches}
    if len(accounts) > 1:
        return None, True
    return matches[0], False


def _save_suggestion(session: Session, txn: RawTxn, decision: Decision, account: Account | None) -> Suggestion:
    row = session.scalar(select(Suggestion).where(Suggestion.raw_txn_id == txn.id))
    if row is None:
        row = Suggestion(entity_id=txn.entity_id, raw_txn_id=txn.id)
        session.add(row)
    row.account_id = account.id if account else None
    row.confidence_bps = decision.confidence_bps
    row.rationale = decision.rationale
    row.decision = "accepted" if decision.auto_post else "pending"
    row.source = decision.source
    row.kind = decision.kind
    row.auto_posted = decision.auto_post
    row.parity_exception = decision.parity_exception
    txn.status = "posted" if decision.auto_post else decision.status
    session.flush()
    return row


def _post_txn(session: Session, txn: RawTxn, account: Account) -> JournalEntry:
    source = txn.source_account.ledger_account
    payee = txn.merchant or txn.name
    lines = lines_for_bank_offset(
        txn_amount_cents=txn.amount_cents,
        source=source,
        target=account,
        payee=payee,
        memo=txn.description or txn.name,
    )
    when = txn.posted_on or txn.authorized_on
    if when is None:
        raise BooksError("transaction has no date")
    entry = post_entry(
        session,
        entity_id=txn.entity_id,
        entry_date=when,
        memo=txn.description or txn.name or payee,
        num=txn.plaid_txn_id[-12:],
        source="transfer" if account.type in {"bank", "credit_card", "asset", "liability"} else "plaid",
        lines=lines,
        external_id=txn.plaid_txn_id,
    )
    txn.journal_entry_id = entry.id
    txn.status = "posted"
    _bump_history(session, txn, account)
    return entry


def _bump_history(session: Session, txn: RawTxn, account: Account) -> None:
    if not auto_post_allowed(account):
        return
    key = txn.merchant_key
    if not key:
        return
    row = session.scalar(
        select(Rule).where(
            Rule.entity_id == txn.entity_id,
            Rule.source == "history",
            Rule.merchant_key == key,
        )
    )
    if row is None:
        row = Rule(
            entity_id=txn.entity_id,
            source="history",
            merchant_key=key,
            pattern=re.escape(key),
            priority=60,
            hits=0,
            auto_post=True,
            active=True,
            note="Learned from a posted transaction",
        )
        session.add(row)
    row.account_id = account.id
    row.hits += 1
    row.auto_post = True
    session.flush()


def categorize_txn(
    session: Session,
    txn: RawTxn,
    settings: Settings | None = None,
    *,
    ai_transport=None,
) -> Suggestion | None:
    settings = settings or load_settings()
    if txn.pending:
        txn.status = "pending"
        session.flush()
        return None
    if txn.status in _FINAL:
        return session.scalar(select(Suggestion).where(Suggestion.raw_txn_id == txn.id))
    text = normalize_text(txn.name, txn.merchant, txn.description)
    txn.merchant_key = merchant_key(txn.merchant, txn.name)
    source_mask = txn.source_account.mask
    decision = _special(text, source_mask)
    account: Account | None = None
    if decision is None:
        rule = _match_rules(session, txn.entity_id, text, txn.merchant_key)
        if rule is not None:
            account = rule.account or (
                session.get(Account, rule.account_id) if rule.account_id else None
            )
            allowed = bool(rule.auto_post) and auto_post_allowed(account)
            decision = Decision(
                account_code=account.code if account else None,
                auto_post=allowed,
                confidence_bps=10000 if allowed else 7000,
                rationale=rule.note or f"Rule {rule.pattern}",
                source="rule",
                kind="ask" if account and account.code in ASK_CODES else "expense",
                parity_exception=rule.parity_exception,
            )
            rule.hits += 1
        else:
            history, conflict = _match_history(session, txn.entity_id, txn.merchant_key)
            if conflict:
                decision = Decision(
                    account_code=None,
                    auto_post=False,
                    confidence_bps=4000,
                    rationale=(
                        "History maps this merchant to more than one account. "
                        "Left in review so it is not miscategorized."
                    ),
                    source="history",
                    kind="ask",
                )
            elif history is not None and history.account_id:
                account = session.get(Account, history.account_id)
                allowed = bool(history.auto_post) and auto_post_allowed(account)
                decision = Decision(
                    account_code=account.code if account else None,
                    auto_post=allowed,
                    confidence_bps=min(9900, 5000 + history.hits * 500),
                    rationale=f"Previously coded to {account.path if account else 'an account'} ({history.hits} times).",
                    source="history",
                    kind="expense",
                    parity_exception=history.parity_exception,
                )
    if decision is None and re.search(r"\bCHECK\b|\bCHK\b", text):
        decision = Decision(
            account_code="exp.staff.contract",
            auto_post=False,
            confidence_bps=4000,
            rationale="Check payee. Confirm Contract Labor before posting.",
            source="rule",
            kind="expense",
        )
    if decision is None:
        decision = _ai_or_ask(session, txn, settings, text, ai_transport)
    if decision.account_code and account is None:
        try:
            account = account_by_code(session, txn.entity_id, decision.account_code)
        except KeyError:
            account = None
            decision.auto_post = False
            decision.rationale = "Suggested account is not on the chart. Left in review."
    if decision.auto_post and not auto_post_allowed(account):
        decision.auto_post = False
        decision.kind = "ask" if account and account.code in ASK_CODES else decision.kind
        if account and account.report_section == EQUITY_SECTION:
            decision.kind = "equity"
            decision.rationale = "Equity is never auto-posted. " + decision.rationale
    if decision.auto_post and account is not None:
        _post_txn(session, txn, account)
    suggestion = _save_suggestion(session, txn, decision, account)
    return suggestion


def _ai_or_ask(session, txn, settings, text, transport) -> Decision:
    postable = session.scalars(
        select(Account).where(
            Account.entity_id == txn.entity_id,
            Account.postable.is_(True),
            Account.active.is_(True),
        )
    )
    coa_lines = [f"{row.code} | {row.path}" for row in postable]
    parsed = None
    if settings.ai_api_key:
        try:
            parsed = suggest_account(
                settings,
                coa_lines=coa_lines,
                merchant=txn.merchant or txn.name,
                description=txn.description,
                amount_cents=txn.amount_cents,
                transport=transport,
            )
        except Exception:
            parsed = None
    if parsed:
        return Decision(
            account_code=parsed["account_code"],
            auto_post=False,
            confidence_bps=parsed["confidence_bps"],
            rationale=parsed["rationale"],
            source="ai",
            kind="ask" if parsed["account_code"] in ASK_CODES else "expense",
        )
    return Decision(
        account_code="exp.ask",
        auto_post=False,
        confidence_bps=1000,
        rationale="No rule or history match. Left in Ask Expenses for review.",
        source="ai" if settings.ai_api_key else "rule",
        kind="ask",
    )


def decide(
    session: Session,
    txn: RawTxn,
    *,
    account_code: str | None = None,
    create_rule: bool = False,
    bulk: bool = False,
    ignore: bool = False,
) -> dict:
    if txn.pending:
        raise BooksError("pending transactions are not posted")
    if txn.status == "posted":
        raise BooksError("already posted; reverse the journal to change it")
    if ignore or not account_code:
        if not ignore:
            raise BooksError("choose an account or ignore the transaction")
        txn.status = "ignored"
        suggestion = session.scalar(select(Suggestion).where(Suggestion.raw_txn_id == txn.id))
        if suggestion is not None:
            suggestion.decision = "rejected"
            suggestion.auto_posted = False
        session.flush()
        return {"status": txn.status, "applied": 1}
    account = require_code(session, txn.entity_id, account_code)
    if not account.postable:
        raise BooksError(f"{account.path} is not postable")
    _post_txn(session, txn, account)
    suggestion = session.scalar(select(Suggestion).where(Suggestion.raw_txn_id == txn.id))
    if suggestion is None:
        suggestion = Suggestion(entity_id=txn.entity_id, raw_txn_id=txn.id)
        session.add(suggestion)
    suggestion.account_id = account.id
    suggestion.decision = "accepted"
    suggestion.auto_posted = False
    suggestion.source = "rule"
    suggestion.kind = _kind_for(account)
    suggestion.rationale = f"Confirmed to {account.path}."
    suggestion.confidence_bps = 10000
    applied = 1
    if create_rule and txn.merchant_key and auto_post_allowed(account):
        _upsert_merchant_rule(session, txn, account)
    if bulk and txn.merchant_key:
        others = session.scalars(
            select(RawTxn).where(
                RawTxn.entity_id == txn.entity_id,
                RawTxn.merchant_key == txn.merchant_key,
                RawTxn.id != txn.id,
                RawTxn.pending.is_(False),
                RawTxn.status.notin_(["posted", "ignored", "removed", "matched", "conflict"]),
            )
        )
        for other in others:
            _post_txn(session, other, account)
            other_suggestion = session.scalar(
                select(Suggestion).where(Suggestion.raw_txn_id == other.id)
            )
            if other_suggestion is None:
                other_suggestion = Suggestion(entity_id=other.entity_id, raw_txn_id=other.id)
                session.add(other_suggestion)
            other_suggestion.account_id = account.id
            other_suggestion.decision = "accepted"
            other_suggestion.rationale = f"Bulk-applied from {txn.merchant_key}."
            applied += 1
    session.flush()
    return {"status": "posted", "applied": applied, "account_code": account.code}


def _upsert_merchant_rule(session: Session, txn: RawTxn, account: Account) -> Rule:
    row = session.scalar(
        select(Rule).where(
            Rule.entity_id == txn.entity_id,
            Rule.source == "rule",
            Rule.merchant_key == txn.merchant_key,
        )
    )
    if row is None:
        row = Rule(
            entity_id=txn.entity_id,
            source="rule",
            merchant_key=txn.merchant_key,
            pattern=re.escape(txn.merchant_key),
            priority=50,
            hits=0,
            note="Created from a review decision",
        )
        session.add(row)
    row.account_id = account.id
    row.auto_post = True
    row.active = True
    row.hits += 1
    session.flush()
    return row


def _kind_for(account: Account) -> str:
    if account.code in ASK_CODES:
        return "ask"
    if account.report_section == EQUITY_SECTION:
        return "equity"
    if account.type in {"bank", "credit_card", "asset", "liability"}:
        return "transfer"
    return "expense"


def txn_month(txn: RawTxn) -> str:
    when = txn.posted_on or txn.authorized_on
    if when is None:
        return ""
    return month_key(when)
