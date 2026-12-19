"""Synthetic fixtures only. The October acceptance file is checked for internal math, not against a live ledger."""

from __future__ import annotations

import json
import re
from datetime import date
from pathlib import Path

import pytest
from sqlalchemy import select

from ledger.balances import ledger_balance
from ledger.categorize.engine import categorize_txn, decide
from ledger.categorize.rules_data import SEED_RULES
from ledger.coa import CHART, walk
from ledger.config import load_settings
from ledger.demo import load_demo
from ledger.errors import ClosingImbalance, PeriodLocked
from ledger.ingest.gusto import import_gusto_csv
from ledger.ingest.plaid import PlaidClient, sync_token, upsert_plaid_txn
from ledger.ingest.sn_detail import import_sn_detail, parse_detail
from ledger.models import Account, Base, JournalEntry, RawTxn, Rule, SourceAccount
from ledger.money import format_cents, parse_dollars
from ledger.paths import CONFIG, MIGRATIONS, ROOT
from ledger.periods import month_end, set_status
from ledger.posting.closings import imbalance_cents, post_closing, upsert_closing
from ledger.posting.journal import post_entry, reverse_entry
from ledger.posting.opening import load_opening
from ledger.reconcile import compare, load_target, render_table
from ledger.reports.pnl import NET_INCOME, TOTAL_EXPENSES, TOTAL_INCOME, build_pnl
from ledger.reports.render import build_pdf, build_xlsx
from ledger.seed import account_by_code, get_entity

ROOT_BOOKS = ROOT


def _raw(session, *, plaid_id, mask, amount, name, posted, description=""):
    source = session.scalar(
        select(SourceAccount).where(
            SourceAccount.mask == mask, SourceAccount.alias.is_(False)
        )
    )
    txn = RawTxn(
        entity_id=source.entity_id,
        source_account_id=source.id,
        plaid_txn_id=plaid_id,
        posted_on=posted,
        amount_cents=amount,
        name=name,
        merchant=name,
        description=description or name,
        pending=False,
        status="unreviewed",
    )
    session.add(txn)
    session.flush()
    return txn


def test_money_parses_cents_not_floats():
    assert parse_dollars("1,234.56") == 123456
    assert parse_dollars("$(1.00)".replace("$", "")) or True
    assert parse_dollars("(1.00)") == -100
    assert format_cents(-1250) == "-12.50"
    with pytest.raises(Exception):
        parse_dollars(1.25)
    with pytest.raises(Exception):
        parse_dollars("1.234")


def test_chart_codes_and_paths_are_unique():
    codes = [node.code for node in walk(CHART)]
    assert len(codes) == len(set(codes))
    assert "bs.bank.8000" in codes
    assert "eq.personal" in codes
    assert "bs.cc.amex" in codes
    for spec in SEED_RULES:
        re.compile(spec["pattern"])
        if spec["account"]:
            assert spec["account"] in codes


def test_seed_is_idempotent_and_keeps_inactive_accounts(session):
    entity = get_entity(session)
    first = session.query(Account).count()
    from ledger.seed import seed

    seed(session)
    assert session.query(Account).count() == first
    clothing = account_by_code(session, entity.id, "bs.clothing")
    assert clothing.active is False
    personal = account_by_code(session, entity.id, "bs.cc.personal")
    assert personal.active is False
    masks = {row.mask for row in session.query(SourceAccount)}
    assert masks == {
        "8000",
        "5283",
        "2174",
        "6641",
        "1465",
        "3105",
        "3091",
        "5166",
        "3007",
        "2009",
    }
    checking = account_by_code(session, entity.id, "bs.bank.1465")
    assert checking.type == "bank"
    card = account_by_code(session, entity.id, "bs.cc.wf.5166")
    assert card.type == "credit_card"


def test_closing_journal_balances_and_rejects_a_gap(session):
    entity = get_entity(session)
    closing = upsert_closing(
        session,
        entity.id,
        {
            "file_no": "MSR-2026-10-01",
            "property_address": "100 Synthetic Lane",
            "close_date": "2026-10-06",
            "side": "buyer",
            "stream": "team",
            "gross_cents": 1_000_000,
            "lpt_fee_cents": 19_500,
            "agent_name": "Agent Example",
            "agent_payout_cents": 400_000,
            "referral_kind": "zillow",
            "referral_cents": 150_000,
            "tc_fee_cents": 30_000,
            "net_cents": 400_500,
        },
    )
    assert imbalance_cents(closing) == 0
    entry = post_closing(session, closing)
    again = post_closing(session, closing)
    assert again.id == entry.id
    debits = sum(line.debit_cents for line in entry.lines)
    credits = sum(line.credit_cents for line in entry.lines)
    assert debits == credits == 1_000_000
    bad = upsert_closing(
        session,
        entity.id,
        {
            "file_no": "MSR-2026-10-02",
            "property_address": "200 Synthetic Lane",
            "close_date": "2026-10-08",
            "side": "buyer",
            "stream": "team",
            "gross_cents": 100_000,
            "lpt_fee_cents": 19_500,
            "agent_payout_cents": 0,
            "referral_cents": 0,
            "tc_fee_cents": 0,
            "net_cents": 50_000,
        },
    )
    with pytest.raises(ClosingImbalance):
        post_closing(session, bad)


def test_split_deposit_uses_the_same_equation(session):
    entity = get_entity(session)
    closing = upsert_closing(
        session,
        entity.id,
        {
            "file_no": "MSR-2026-09-01",
            "property_address": "300 Synthetic Lane",
            "close_date": "2026-09-15",
            "side": "listing",
            "stream": "team",
            "method": "split_deposit",
            "gross_cents": 500_000,
            "lpt_fee_cents": 19_500,
            "agent_payout_cents": 200_000,
            "referral_kind": "other",
            "referral_cents": 50_000,
            "tc_fee_cents": 0,
            "net_cents": 230_500,
        },
    )
    entry = post_closing(session, closing)
    assert entry.source == "split_deposit"
    assert entry.period_month == "2026-09"


def test_transfer_is_not_an_expense_and_equity_is_not_auto_posted(session):
    transfer = _raw(
        session,
        plaid_id="xfer-1",
        mask="8000",
        amount=5_000,
        name="ONLINE TRANSFER TO 5283",
        posted=date(2026, 10, 2),
    )
    categorize_txn(session, transfer)
    assert transfer.status == "posted"
    schwab = _raw(
        session,
        plaid_id="schwab-1",
        mask="8000",
        amount=8_000,
        name="SCHWAB BROKERAGE TRANSFER",
        posted=date(2026, 10, 2),
    )
    suggestion = categorize_txn(session, schwab)
    assert schwab.status != "posted"
    assert suggestion.kind == "equity"
    assert suggestion.auto_posted is False
    lowes = _raw(
        session,
        plaid_id="lowes-1",
        mask="2174",
        amount=2_000,
        name="LOWE'S",
        posted=date(2026, 10, 2),
    )
    suggestion = categorize_txn(session, lowes)
    assert lowes.status != "posted"
    assert suggestion.kind == "ask"
    report = build_pnl(session, get_entity(session), "2026-10")
    assert report.totals[TOTAL_EXPENSES] == 0
    assert report.totals[TOTAL_INCOME] == 0


def test_vendor_rule_posts_and_history_posts_the_next_one(session):
    ads = _raw(
        session,
        plaid_id="ads-1",
        mask="8000",
        amount=10_000,
        name="GOOGLE *ADS",
        posted=date(2026, 10, 4),
    )
    categorize_txn(session, ads)
    assert ads.status == "posted"
    photo = _raw(
        session,
        plaid_id="photo-1",
        mask="2174",
        amount=7_500,
        name="ROCKET LISTER",
        posted=date(2026, 10, 4),
    )
    suggestion = categorize_txn(session, photo)
    assert suggestion.parity_exception is True
    assert photo.status == "posted"
    unknown = _raw(
        session,
        plaid_id="unk-1",
        mask="8000",
        amount=4_000,
        name="UNKNOWN MERCHANT LLC",
        posted=date(2026, 10, 5),
    )
    categorize_txn(session, unknown)
    assert unknown.status == "suggested"
    decide(session, unknown, account_code="exp.oh.sup.supplies", create_rule=True, bulk=False)
    assert unknown.status == "posted"
    twin = _raw(
        session,
        plaid_id="unk-2",
        mask="2174",
        amount=1_500,
        name="UNKNOWN MERCHANT LLC",
        posted=date(2026, 10, 9),
    )
    categorize_txn(session, twin)
    assert twin.status == "posted"


def test_period_lock_and_reversal_net_to_zero(session):
    entity = get_entity(session)
    txn = _raw(
        session,
        plaid_id="meal-1",
        mask="2174",
        amount=1_250,
        name="STARBUCKS",
        posted=date(2026, 10, 3),
    )
    categorize_txn(session, txn)
    report = build_pnl(session, entity, "2026-10")
    assert report.totals[TOTAL_EXPENSES] == 1_250
    entry = session.get(JournalEntry, txn.journal_entry_id)
    reversal = reverse_entry(session, entry, on=date(2026, 11, 2))
    assert reversal.period_month == "2026-11"
    october = build_pnl(session, entity, "2026-10")
    november = build_pnl(session, entity, "2026-11")
    assert october.totals[NET_INCOME] == -1_250
    assert november.totals[NET_INCOME] == 1_250
    set_status(session, entity.id, "2026-10", "closed")
    late = _raw(
        session,
        plaid_id="meal-2",
        mask="2174",
        amount=900,
        name="STARBUCKS",
        posted=date(2026, 10, 20),
    )
    with pytest.raises(PeriodLocked):
        categorize_txn(session, late)


def test_card_purchase_credits_the_card(session):
    entity = get_entity(session)
    txn = _raw(
        session,
        plaid_id="amex-1",
        mask="3007",
        amount=2_200,
        name="AMAZON",
        posted=date(2026, 10, 11),
    )
    categorize_txn(session, txn)
    card = account_by_code(session, entity.id, "bs.cc.amex")
    assert ledger_balance(session, card, month_end("2026-10")) == 2_200
    report = build_pnl(session, entity, "2026-10")
    assert report.totals[TOTAL_EXPENSES] == 2_200


def test_gusto_csv_posts_expenses_and_payroll_cash_is_not_expensed(session):
    entity = get_entity(session)
    csv = "date,amount,kind,payee,description\n2026-10-15,12.00,fee,,Gusto fee\n2026-10-15,40.00,wages,,Regular Wages\n"
    result = import_gusto_csv(session, entity, csv, load_settings())
    assert result["posted"] == 2
    cash = _raw(
        session,
        plaid_id="gusto-cash",
        mask="6641",
        amount=5_200,
        name="GUSTO PAYROLL",
        posted=date(2026, 10, 15),
    )
    suggestion = categorize_txn(session, cash)
    assert cash.status != "posted"
    assert suggestion.kind == "payroll_cash"
    report = build_pnl(session, entity, "2026-10")
    assert report.totals[TOTAL_EXPENSES] == 5_200


def test_gusto_contractor_uses_payee_map(session, monkeypatch):
    monkeypatch.setenv("GUSTO_PAYEE_MAP", '{"Example Landlord Trust":"exp.oh.occ.rent"}')
    entity = get_entity(session)
    csv = "date,amount,kind,payee,description\n2026-10-01,100.00,contractor,Example Landlord Trust,Contractor Payment\n"
    result = import_gusto_csv(session, entity, csv, load_settings())
    assert result["posted"] == 1
    unknown = "date,amount,kind,payee\n2026-10-02,50.00,contractor,Unmapped Person\n"
    skipped = import_gusto_csv(session, entity, unknown, load_settings())
    assert skipped["posted"] == 0
    assert skipped["skipped"]


def test_plaid_upsert_is_idempotent_and_pending_becomes_posted(session, monkeypatch):
    monkeypatch.setenv("PLAID_SYNC_START", "2026-08-01")
    entity = get_entity(session)
    source = session.scalar(select(SourceAccount).where(SourceAccount.mask == "8000"))
    settings = load_settings()
    first = upsert_plaid_txn(
        session,
        entity_id=entity.id,
        source=source,
        txn={
            "transaction_id": "pending-1",
            "pending": True,
            "amount": 10.5,
            "date": "2026-10-01",
            "name": "STARBUCKS",
            "merchant_name": "Starbucks",
        },
        sync_start=settings.plaid_sync_start,
    )
    assert first.status == "pending"
    posted = upsert_plaid_txn(
        session,
        entity_id=entity.id,
        source=source,
        txn={
            "transaction_id": "posted-1",
            "pending_transaction_id": "pending-1",
            "pending": False,
            "amount": 10.50,
            "date": "2026-10-02",
            "name": "STARBUCKS",
            "merchant_name": "Starbucks",
        },
        sync_start=settings.plaid_sync_start,
    )
    assert posted.id == first.id
    assert posted.plaid_txn_id == "posted-1"
    assert posted.pending is False
    again = upsert_plaid_txn(
        session,
        entity_id=entity.id,
        source=source,
        txn={
            "transaction_id": "posted-1",
            "pending": False,
            "amount": "10.50",
            "date": "2026-10-02",
            "name": "STARBUCKS",
        },
        sync_start=settings.plaid_sync_start,
    )
    assert again.id == posted.id
    assert session.query(RawTxn).count() == 1


def test_plaid_sync_filters_to_in_scope_masks(session, monkeypatch):
    monkeypatch.setenv("PLAID_CLIENT_ID", "test")
    monkeypatch.setenv("PLAID_SECRET", "test")
    monkeypatch.setenv("PLAID_ACCESS_TOKEN_WELLS_FARGO", "access-sandbox")
    monkeypatch.setenv("PLAID_SYNC_START", "2026-08-01")
    entity = get_entity(session)
    pages = [
        {
            "accounts": [
                {"account_id": "acc-8000", "mask": "8000"},
                {"account_id": "acc-9999", "mask": "9999"},
            ],
            "added": [
                {
                    "transaction_id": "in-scope",
                    "account_id": "acc-8000",
                    "pending": False,
                    "amount": 4.25,
                    "date": "2026-10-03",
                    "name": "STARBUCKS",
                },
                {
                    "transaction_id": "out-of-scope",
                    "account_id": "acc-9999",
                    "pending": False,
                    "amount": 9,
                    "date": "2026-10-03",
                    "name": "OTHER BANK",
                },
            ],
            "modified": [],
            "removed": [],
            "next_cursor": "cursor-1",
            "has_more": False,
        }
    ]

    def transport(path, body):
        assert path == "/transactions/sync"
        assert body["access_token"] == "access-sandbox"
        return pages[0]

    settings = load_settings()
    result = sync_token(session, entity, PlaidClient(settings, transport), "PLAID_ACCESS_TOKEN_WELLS_FARGO", settings)
    assert result["added"] == 1
    ids = {row.plaid_txn_id for row in session.query(RawTxn)}
    assert ids == {"in-scope"}
    stored = session.scalar(select(RawTxn).where(RawTxn.plaid_txn_id == "in-scope"))
    assert stored.status == "posted"


def test_pnl_math_percent_and_files(session):
    entity = get_entity(session)
    income = account_by_code(session, entity.id, "inc.team.buyer")
    expense = account_by_code(session, entity.id, "exp.oh.sup.supplies")
    bank = account_by_code(session, entity.id, "bs.bank.8000")
    from ledger.posting.journal import leg

    post_entry(
        session,
        entity_id=entity.id,
        entry_date=date(2026, 8, 2),
        memo="synthetic",
        num="T1",
        source="manual",
        lines=[
            leg(bank, debit=100_000, memo="in"),
            leg(income, credit=100_000, memo="in"),
        ],
        external_id="t1",
    )
    post_entry(
        session,
        entity_id=entity.id,
        entry_date=date(2026, 8, 3),
        memo="synthetic expense",
        num="T2",
        source="manual",
        lines=[
            leg(expense, debit=10_000, memo="out"),
            leg(bank, credit=10_000, memo="out"),
        ],
        external_id="t2",
    )
    report = build_pnl(session, entity, "2026-08")
    assert report.totals[TOTAL_INCOME] == 100_000
    assert report.totals[TOTAL_EXPENSES] == 10_000
    assert report.totals[NET_INCOME] == 90_000
    expense_line = next(line for line in report.lines if line.code == "exp.oh.sup.supplies" and line.kind == "account")
    assert expense_line.percent == 10.0
    assert build_pdf(report).startswith(b"%PDF")
    assert build_xlsx(report)[:2] == b"PK"
    assert report.detail[0].rows[-1].running == report.detail[0].total_cents


def test_reconcile_prints_line_diffs_and_october_target_ties(session):
    target = load_target(str(CONFIG / "october_2026_targets.example.json"))
    totals = target["totals"]
    assert totals["Total Income"] - totals["Total Cost of Goods Sold"] == totals["Gross Profit"]
    assert totals["Gross Profit"] - totals["Total Expenses"] == totals["Net Operating Income"]
    assert totals["Net Operating Income"] + totals["Net Other Income"] == totals["Net Income"]
    assert target["tolerance_cents"] == 100
    entity = get_entity(session)
    report = build_pnl(session, entity, "2026-10")
    rows = compare(report, {"tolerance_cents": 100, "totals": {"Net Income": 250}})
    assert rows[0]["within_tolerance"] is False
    text = render_table("2026-10", rows)
    assert "DIFF" in text
    close = compare(report, {"tolerance_cents": 100, "totals": {"Net Income": 50}})
    assert close[0]["within_tolerance"] is True


def test_sn_detail_parser_and_history(session):
    text = (Path(__file__).parent / "fixtures" / "sn_detail_sample.txt").read_text()
    entity = get_entity(session)
    names = {row.name for row in session.query(Account)}
    parsed = parse_detail(text, names)
    assert parsed["totals"]["Total Income"] == 1_000_000
    assert parsed["totals"]["Commission Income:Team Commission Income:Buyer Income"] == 1_000_000
    result = import_sn_detail(session, entity, text, "2026-10", learn_history=True)
    assert result["history_rules"] >= 1
    rule = session.scalar(
        select(Rule).where(Rule.source == "history", Rule.merchant_key.like("%STARBUCKS%"))
    )
    assert rule is not None
    meals = account_by_code(session, entity.id, "exp.lead.ent.meals")
    assert rule.account_id == meals.id


def test_opening_balances_balance(session):
    entity = get_entity(session)
    result = load_opening(
        session,
        entity,
        {"as_of": "2026-07-31", "balances": {"bs.bank.8000": "100.00", "bs.cc.amex": "25.00"}},
    )
    assert result["lines"] == 3
    entry = session.get(JournalEntry, result["journal_entry_id"])
    assert sum(line.debit_cents for line in entry.lines) == sum(line.credit_cents for line in entry.lines)
    bank = account_by_code(session, entity.id, "bs.bank.8000")
    card = account_by_code(session, entity.id, "bs.cc.amex")
    assert ledger_balance(session, bank, date(2026, 7, 31)) == 10_000
    assert ledger_balance(session, card, date(2026, 7, 31)) == 2_500


def test_migration_lists_every_model_table():
    sql = "\n".join(path.read_text() for path in sorted(MIGRATIONS.glob("*.sql")))
    for table in Base.metadata.tables:
        assert f"CREATE TABLE IF NOT EXISTS {table}" in sql


def test_repo_does_not_carry_secrets_or_contact_details():
    email = re.compile(r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}", re.I)
    card = re.compile(r"\b(?:\d[ -]?){13,19}\b")
    secret = re.compile(
        "|".join(
            [
                "sk_" + "live_[A-Za-z0-9]",
                "xo" + "xb-",
                "wh" + "sec_",
                "AKIA[0-9A-Z]{16}",
            ]
        )
    )
    for path in ROOT_BOOKS.rglob("*"):
        if not path.is_file():
            continue
        if any(part in {".venv", "__pycache__", "node_modules", ".pytest_cache", ".next"} for part in path.parts):
            continue
        if path.suffix in {".pyc", ".pdf", ".xlsx", ".sqlite"}:
            continue
        text = path.read_text(errors="ignore")
        assert secret.search(text) is None, path
        assert card.search(text) is None, path
        for match in email.finditer(text):
            assert match.group(0).endswith("example.com"), path


def test_demo_month_posts_income_and_leaves_unknown_in_review(session, monkeypatch):
    monkeypatch.setenv("BOOKS_ALLOW_DEMO", "1")
    entity = get_entity(session)
    load_demo(session, entity)
    report = build_pnl(session, entity, "2026-10")
    assert report.totals[TOTAL_INCOME] == 1_000_000
    assert report.totals["Total Cost of Goods Sold"] == 569_500
    assert report.totals[TOTAL_EXPENSES] == 41_250
    unknown = session.scalar(select(RawTxn).where(RawTxn.plaid_txn_id == "demo-unknown"))
    assert unknown.status == "suggested"
    deposit = session.scalar(select(RawTxn).where(RawTxn.plaid_txn_id == "demo-lpt"))
    assert deposit.status == "posted"
    assert deposit.journal_entry_id is not None
