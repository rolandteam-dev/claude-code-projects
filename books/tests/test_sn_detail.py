"""Synthetic Simple Numbers P&L Detail fixtures. No live bank rows or client files."""

from __future__ import annotations

from datetime import date
from pathlib import Path

from sqlalchemy import select

from ledger.categorize.engine import categorize_txn
from ledger.categorize.normalize import merchant_key
from ledger.ingest.sn_detail import (
    _clean_account_path,
    import_sn_detail,
    parse_detail,
    payee_from_memo,
)
from ledger.models import Account, RawTxn, Rule, SnLine, SourceAccount
from ledger.seed import account_by_code, get_entity

FIXTURES = Path(__file__).parent / "fixtures"


def _names(session) -> set[str]:
    names = {row.name for row in session.query(Account)}
    names.update(
        {
            "Income",
            "Cost of Goods Sold",
            "Expenses",
            "Other Income",
            "Other Expenses",
            "Ordinary Income/Expense",
            "Ordinary Income/Expenses",
        }
    )
    return names


def _raw(session, *, plaid_id, mask, amount, name, posted):
    source = session.scalar(
        select(SourceAccount).where(SourceAccount.mask == mask, SourceAccount.alias.is_(False))
    )
    txn = RawTxn(
        entity_id=source.entity_id,
        source_account_id=source.id,
        plaid_txn_id=plaid_id,
        posted_on=posted,
        amount_cents=amount,
        name=name,
        merchant=name,
        description=name,
        pending=False,
        status="unreviewed",
    )
    session.add(txn)
    session.flush()
    return txn


def test_compact_2026_fixture_still_learns_starbucks(session):
    text = (FIXTURES / "sn_detail_sample.txt").read_text()
    entity = get_entity(session)
    parsed = parse_detail(text, _names(session))
    assert parsed["totals"]["Total Income"] == 1_000_000
    result = import_sn_detail(session, entity, text, "2026-10", learn_history=True)
    assert result["history_rules"] >= 1
    rule = session.scalar(
        select(Rule).where(Rule.source == "history", Rule.merchant_key.like("%STARBUCKS%"))
    )
    assert rule is not None


def test_2025_layout_learns_memo_not_transaction_type(session):
    text = (FIXTURES / "sn_detail_2025_layout.txt").read_text()
    parsed = parse_detail(text, _names(session))
    fello = next(row for row in parsed["transactions"] if "LEADGEN" in row["memo"].upper())
    assert fello["date"] == "2025-04-30"
    assert fello["path"] == "Lead Gen/Marketing:General Advertising:Internet Lead Gen:Fello"
    key = payee_from_memo(fello["memo"])
    assert key == merchant_key("SYNTH LEADGEN CLEVELAND OH XXXX2009")
    assert not key.startswith("EXPENSE")
    meals = next(row for row in parsed["transactions"] if "SYNTH CAFE" in row["memo"].upper())
    meals_key = payee_from_memo(meals["memo"])
    assert meals_key == merchant_key(
        "PURCHASE AUTHORIZED ON 04/04 SYNTH CAFE HENDERSON NV CARD 4589"
    )
    assert "WF COMPANY CARD" not in meals_key
    ylopo = next(row for row in parsed["transactions"] if "SYNTH LEADS" in row["memo"].upper())
    assert ylopo["path"] == "Lead Gen/Marketing:General Advertising:Internet Lead Gen:Ylopo"


def test_wrapped_total_and_missing_parent_still_learn_ylopo(session):
    text = """
Profit and Loss Detail
April 2025
Expenses
Lead Gen/Marketing
General Advertising
Ylopo
04/02/2025 Expense SYNTH LEADS MARINA DEL REY CA XXXX2009 2859.39 2859.39
Total for Ylopo $2,859.39
Total for Website Maintenance/Software with
sub-accounts $1,562.12
"""
    entity = get_entity(session)
    result = import_sn_detail(session, entity, text, "2025-04", learn_history=True)
    assert result["history_rules"] >= 1
    key = merchant_key("SYNTH LEADS MARINA DEL REY CA XXXX2009")
    rule = session.scalar(select(Rule).where(Rule.source == "history", Rule.merchant_key == key))
    assert rule is not None
    ylopo = account_by_code(session, entity.id, "exp.lead.ads.ilg.ylopo")
    assert rule.account_id == ylopo.id


def test_2026_iso_dates_learn_memo_not_qbo_name(session):
    text = (FIXTURES / "sn_detail_2026_layout.txt").read_text()
    parsed = parse_detail(text, _names(session))
    assert parsed["transactions"], "ISO dates on 2026 reports must parse"
    dialer = next(row for row in parsed["transactions"] if "DIALER" in row["memo"].upper())
    assert dialer["date"] == "2026-10-12"
    key = payee_from_memo(dialer["memo"])
    assert key == merchant_key("SYNTH DIALER CAGUAS PR XXXX3007")
    assert "SYNTH DIALER CAGUAS" in key
    assert not key.startswith("EXPENSE")
    meals = next(row for row in parsed["transactions"] if "SYNTH CAFE" in row["memo"].upper())
    assert payee_from_memo(meals["memo"]) == merchant_key(
        "PURCHASE AUTHORIZED ON 10/03 SYNTH CAFE HENDERSON NV CARD 4589"
    )


def test_learned_rules_match_wells_and_amex_descriptions(session):
    entity = get_entity(session)
    text_2025 = (FIXTURES / "sn_detail_2025_layout.txt").read_text()
    text_2026 = (FIXTURES / "sn_detail_2026_layout.txt").read_text()
    import_sn_detail(session, entity, text_2025, "2025-04", learn_history=True)
    import_sn_detail(session, entity, text_2026, "2026-10", learn_history=True)

    wf = _raw(
        session,
        plaid_id="wf-synth-cafe",
        mask="2174",
        amount=1250,
        name="PURCHASE AUTHORIZED ON 04/04 SYNTH CAFE HENDERSON NV CARD 4589",
        posted=date(2026, 10, 4),
    )
    amex = _raw(
        session,
        plaid_id="amex-synth-fello",
        mask="3007",
        amount=76925,
        name="SYNTH LEADGEN CLEVELAND OH XXXX2009",
        posted=date(2026, 10, 5),
    )
    dialer = _raw(
        session,
        plaid_id="amex-synth-dialer",
        mask="3007",
        amount=16900,
        name="SYNTH DIALER CAGUAS PR XXXX3007",
        posted=date(2026, 10, 12),
    )
    meals = account_by_code(session, entity.id, "exp.lead.ent.meals")
    fello = account_by_code(session, entity.id, "exp.lead.ads.ilg.fello")
    mojo = account_by_code(session, entity.id, "exp.lead.ads.ilg.mojo")

    wf_suggestion = categorize_txn(session, wf)
    amex_suggestion = categorize_txn(session, amex)
    dialer_suggestion = categorize_txn(session, dialer)

    assert wf_suggestion.source == "history"
    assert wf_suggestion.account_id == meals.id
    assert amex_suggestion.source == "history"
    assert amex_suggestion.account_id == fello.id
    assert dialer_suggestion.source == "history"
    assert dialer_suggestion.account_id == mojo.id


def test_2024_layout_drops_account_names_and_page_numbers(session):
    text = (FIXTURES / "sn_detail_2024_layout.txt").read_text()
    parsed = parse_detail(text, _names(session))
    memos = [row["memo"].upper() for row in parsed["transactions"]]
    keys = [payee_from_memo(row["memo"]) for row in parsed["transactions"]]
    assert len(parsed["transactions"]) == 3
    assert any("ZILLOW AGENT SOLUTIO" in memo for memo in memos)
    assert any("STAPLES" in memo for memo in memos)
    assert any("SYNTH CAFE" in memo for memo in memos)
    for memo, key in zip(memos, keys):
        assert "FOLLOW UP BOSS" not in memo
        assert "OFFICE SUPPLIES" not in memo
        assert not memo.startswith("MEALS")
        assert "PAGE" not in memo
        assert not key.startswith("2 ")
        assert "PAGE" not in key
        assert "FOLLOW UP BOSS" not in key
    zillow = next(row for row in parsed["transactions"] if "ZILLOW" in row["memo"].upper())
    staples = next(row for row in parsed["transactions"] if "STAPLES" in row["memo"].upper())
    meals = next(row for row in parsed["transactions"] if "SYNTH CAFE" in row["memo"].upper())
    assert zillow["path"].endswith("Follow Up Boss")
    assert staples["path"].endswith("Office Supplies/Consumables")
    assert meals["path"].endswith("Meals")
    assert "Follow Up Boss:Follow Up Boss" not in zillow["path"]
    assert "Follow Up Boss:Supplies" not in staples["path"]


def test_2024_history_matches_short_staples_and_cafe_merchants(session):
    entity = get_entity(session)
    text = (FIXTURES / "sn_detail_2024_layout.txt").read_text()
    import_sn_detail(session, entity, text, "2024-06", learn_history=True)
    staples = _raw(
        session,
        plaid_id="wf-staples-short",
        mask="2174",
        amount=4210,
        name="STAPLES",
        posted=date(2026, 10, 8),
    )
    cafe = _raw(
        session,
        plaid_id="wf-synth-cafe-short",
        mask="2174",
        amount=1875,
        name="SYNTH CAFE",
        posted=date(2026, 10, 9),
    )
    supplies = account_by_code(session, entity.id, "exp.oh.sup.supplies")
    meals = account_by_code(session, entity.id, "exp.lead.ent.meals")
    staples_suggestion = categorize_txn(session, staples)
    cafe_suggestion = categorize_txn(session, cafe)
    assert staples_suggestion.source == "history"
    assert staples_suggestion.account_id == supplies.id
    assert cafe_suggestion.source == "history"
    assert cafe_suggestion.account_id == meals.id


_WRAPPED_WF_ADDRESSES = (
    "4484 Valley Regal Way North Las Vegas, WF Business Checking",
    "1203 Gibson Heights Ave Henderson, NV WF Business Checking",
    "849 Rusty Anchor Way Henderson, NV WF Business Checking",
    "221 Mission Catalina Lane, Las Vegas , NV WF Business Checking",
    "1642 Lefty Garcia Way, Henderson, NV WF Business Checking",
    "855 N Stephanie St. #1023 , Henderson, NV WF Business Checking",
)


def _wrapped_commission_report(*, iso_dates: bool = False) -> str:
    """Older Simple Numbers extracts wrap the property address onto the next line."""
    date = (lambda month, day: f"2024-{month:02d}-{day:02d}") if iso_dates else (
        lambda month, day: f"{month:02d}/{day:02d}/2024"
    )
    income_rows = []
    cogs_rows = []
    for index, address in enumerate(_WRAPPED_WF_ADDRESSES, start=1):
        income_rows.append(f"{date(8, index)} Deposit {1000 * index:.2f} {1000 * index:.2f}")
        income_rows.append(address)
        cogs_rows.append(f"{date(8, index)} Check {400 * index:.2f} {400 * index:.2f}")
        cogs_rows.append(address)
    extra = []
    for n in range(7, 16):
        extra.append(
            f"{date(8, n)} Deposit {1000 * n:.2f} {1000 * n:.2f}\n"
            f"{1000 + n} Extra Closing Way Henderson, NV WF Business Checking"
        )
    return f"""
Profit and Loss Detail
August 2024

Income
Commission Income
Team Commission Income
{chr(10).join(income_rows)}
{chr(10).join(extra)}
Total for Team Commission Income 120000.00
Total for Commission Income 120000.00
Total Income 120000.00

Cost of Sale
Commissions Paid Out
{chr(10).join(cogs_rows)}
Total for Commissions Paid Out 8400.00
Total for Cost of Sale 8400.00
"""


def test_wrapped_wf_business_checking_lines_do_not_enter_account_path(session):
    text = _wrapped_commission_report()
    parsed = parse_detail(text, _names(session))
    income_paths = {
        row["path"]
        for row in parsed["transactions"]
        if row["path"].startswith("Commission Income")
    }
    cogs_paths = {
        row["path"] for row in parsed["transactions"] if row["path"].startswith("Cost of Sale")
    }
    assert income_paths == {"Commission Income:Team Commission Income"}
    assert cogs_paths == {"Cost of Sale:Commissions Paid Out"}
    for path in parsed["totals"]:
        assert "WF Business Checking" not in path
        assert "Valley Regal" not in path
        assert "Gibson Heights" not in path
        assert "Rusty Anchor" not in path
        assert "Mission Catalina" not in path
        assert "Lefty Garcia" not in path
        assert "Stephanie" not in path
        assert len(path) < 500
    assert parsed["totals"]["Commission Income:Team Commission Income"] == 12_000_000
    assert parsed["totals"]["Cost of Sale:Commissions Paid Out"] == 840_000
    assert parsed["totals"]["Commission Income"] == 12_000_000
    assert parsed["totals"]["Cost of Sale"] == 840_000


def test_wrapped_wf_lines_keep_2026_iso_account_headers(session):
    text = _wrapped_commission_report(iso_dates=True).replace("August 2024", "October 2026")
    parsed = parse_detail(text, _names(session))
    assert {row["path"] for row in parsed["transactions"]} == {
        "Commission Income:Team Commission Income",
        "Cost of Sale:Commissions Paid Out",
    }
    for path in list(parsed["totals"]) + [row["path"] for row in parsed["transactions"]]:
        assert len(path) < 500
        assert "WF Business Checking" not in path


def test_import_sn_detail_persists_clean_account_paths(session):
    entity = get_entity(session)
    text = _wrapped_commission_report()
    result = import_sn_detail(session, entity, text, "2024-08")
    assert result["totals"] >= 4
    rows = list(
        session.scalars(
            select(SnLine).where(SnLine.entity_id == entity.id, SnLine.period_month == "2024-08")
        )
    )
    assert rows
    paths = {row.account_path for row in rows}
    assert "Commission Income:Team Commission Income" in paths
    assert "Cost of Sale:Commissions Paid Out" in paths
    for path in paths:
        assert len(path) <= 500
        assert "WF Business Checking" not in path
        assert "Valley Regal Way" not in path


def test_clean_account_path_drops_wrapped_descriptions_and_caps_length():
    names = {"Commission Income", "Team Commission Income", "Cost of Sale", "Commissions Paid Out"}
    real = "Commission Income:Team Commission Income"
    chained = real + ":" + ":".join(_WRAPPED_WF_ADDRESSES)
    assert _clean_account_path(real, names) == real
    assert _clean_account_path(chained, names) == real
    long_names = {f"Section {index} {'N' * 40}" for index in range(20)}
    capped = _clean_account_path(":".join(sorted(long_names)), long_names)
    assert 0 < len(capped) <= 500
    assert all(part in long_names for part in capped.split(":"))
