"""Monthly / quarterly P&L review: tax view, business view, and Andy-style coaching."""

from __future__ import annotations

import calendar
from dataclasses import dataclass, field
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.errors import BooksError
from ledger.models import Account, Closing, Entity, JournalEntry, JournalLine
from ledger.periods import month_end, month_key
from ledger.roster import list_roster, match_agent, roster_index

PNL_SECTIONS = ("income", "cogs", "expense", "other_income", "other_expense")
PERIODS = frozenset({"month", "quarter", "ytd", "custom"})
SEGMENTS = frozenset({"all", "core", "soi"})

UNCATEGORIZED_INCOME = frozenset({"inc.uncat", "inc.ask"})
OWNER_PAY_PREFIX = "exp.staff.sal.mm"
BELOW_THE_LINE_INCOME = {
    "oi.flip": "Investment / flip income",
    "oi.msa": "MSA income",
    "oi.revshare": "Revenue share",
    "oi.other": "Other income (JV / loan-company and similar)",
    "oi.warranty": "Home warranty income",
}
BELOW_THE_LINE_EXPENSE = {
    "oe.charity": "Charitable contributions",
}
PASS_THROUGH_MARKERS = ("pass-through", "pass through", "passthrough")

AGENT_SPLIT_CODES = frozenset(
    {
        "cogs.soi.buyer",
        "cogs.soi.lease",
        "cogs.soi.referral",
        "cogs.team.buyer",
        "cogs.team.listing",
        "cogs.team.referral",
        "cogs.team.showing",
        "cogs.other.bonus",
        "cogs.legacy",
    }
)
REFERRAL_CODES = frozenset(
    {
        "cogs.soi.referrals.zillow",
        "cogs.team.referrals.other",
        "cogs.team.referrals.zillow",
    }
)
BROKER_PREFIX = "cogs.broker"

NEAR_ZERO_COS_PCT = 1.0
UNCATEGORIZED_GATE_PCT = 20.0


def _pct(cents: int, revenue: int) -> float | None:
    if revenue == 0:
        return None
    return round(cents / revenue * 100, 1)


def _money(cents: int, revenue: int) -> dict:
    return {"cents": cents, "pct": _pct(cents, revenue)}


def _parse_date(value: str | None, label: str) -> date | None:
    if not value:
        return None
    try:
        year, month, day = value.split("-")
        return date(int(year), int(month), int(day))
    except ValueError as exc:
        raise BooksError(f"{label} must be YYYY-MM-DD") from exc


def _quarter_bounds(anchor: date) -> tuple[date, date]:
    start_month = ((anchor.month - 1) // 3) * 3 + 1
    start = date(anchor.year, start_month, 1)
    end_month = start_month + 2
    end = date(anchor.year, end_month, calendar.monthrange(anchor.year, end_month)[1])
    return start, end


def resolve_period(
    period: str,
    start_date: str | None,
    end_date: str | None,
    as_of: date,
) -> tuple[date, date, str]:
    kind = (period or "month").strip().lower()
    if kind not in PERIODS:
        raise BooksError("period must be month, quarter, ytd, or custom")
    start = _parse_date(start_date, "start_date")
    end = _parse_date(end_date, "end_date")
    if kind == "custom":
        if start is None or end is None:
            raise BooksError("custom period needs start_date and end_date")
        if start > end:
            raise BooksError("start_date must be on or before end_date")
        return start, end, kind
    anchor = end or start or as_of
    if kind == "month":
        first = date(anchor.year, anchor.month, 1)
        return first, month_end(month_key(anchor)), kind
    if kind == "quarter":
        first, last = _quarter_bounds(anchor)
        return first, last, kind
    first = date(anchor.year, 1, 1)
    last = end or as_of
    if last < first:
        last = first
    return first, last, kind


def ytd_bounds(period_end: date) -> tuple[date, date]:
    return date(period_end.year, 1, 1), period_end


def _signed(account: Account, debit: int, credit: int) -> int:
    if account.normal == "debit":
        return debit - credit
    return credit - debit


def _is_owner_pay(code: str) -> bool:
    return code == OWNER_PAY_PREFIX or code.startswith(OWNER_PAY_PREFIX + ".")


def _is_pass_through(*parts: str) -> bool:
    text = " ".join(part or "" for part in parts).lower()
    return any(marker in text for marker in PASS_THROUGH_MARKERS)


def _cos_bucket(code: str) -> str:
    if code in REFERRAL_CODES or ".referrals." in code:
        return "referral_fees"
    if code == BROKER_PREFIX or code.startswith(BROKER_PREFIX + "."):
        return "broker_cost"
    if code in AGENT_SPLIT_CODES or code.startswith("cogs."):
        return "agent_splits"
    return "agent_splits"


def _opex_bucket(code: str) -> str:
    if code == "exp.lead" or code.startswith("exp.lead."):
        return "lead_gen"
    if code == "exp.staff" or code.startswith("exp.staff."):
        return "people"
    return "overhead"


def _account_segment(code: str) -> str | None:
    if code.startswith("inc.soi") or code.startswith("cogs.soi"):
        return "soi"
    if (
        code.startswith("inc.team")
        or code.startswith("inc.owner")
        or code.startswith("cogs.team")
    ):
        return "core"
    return None


def _stream_segment(stream: str) -> str | None:
    if stream == "soi":
        return "soi"
    if stream in {"team", "owner"}:
        return "core"
    return None


@dataclass
class ActivityLine:
    account: Account
    cents: int
    payee: str
    memo: str
    entry_id: int
    segment: str | None
    attributed: bool


@dataclass
class BucketSet:
    revenue: int = 0
    agent_splits: int = 0
    referral_fees: int = 0
    broker_cost: int = 0
    other_cos: int = 0
    lead_gen: int = 0
    people: int = 0
    overhead: int = 0
    owner_pay: int = 0
    other_income: int = 0
    other_expense: int = 0
    uncategorized_income: int = 0
    ask_expenses: int = 0
    below_the_line: list[dict] = field(default_factory=list)

    @property
    def cost_of_sale(self) -> int:
        return self.agent_splits + self.referral_fees + self.broker_cost + self.other_cos

    @property
    def operating_expenses(self) -> int:
        return self.lead_gen + self.people + self.overhead

    @property
    def gross_profit(self) -> int:
        return self.revenue - self.cost_of_sale

    @property
    def net_operating_profit(self) -> int:
        return self.gross_profit - self.operating_expenses

    @property
    def net_income(self) -> int:
        return self.net_operating_profit + self.other_income - self.other_expense


def _load_lines(
    session: Session,
    entity_id: int,
    start: date,
    end: date,
    team_segment: str,
) -> tuple[list[ActivityLine], dict]:
    roster_rows = list_roster(session, entity_id)
    index = roster_index(roster_rows)
    closings = {
        row.journal_entry_id: row
        for row in session.scalars(
            select(Closing).where(
                Closing.entity_id == entity_id, Closing.journal_entry_id.is_not(None)
            )
        )
        if row.journal_entry_id
    }
    rows = session.execute(
        select(JournalLine, Account, JournalEntry)
        .join(Account, Account.id == JournalLine.account_id)
        .join(JournalEntry, JournalEntry.id == JournalLine.entry_id)
        .where(
            JournalLine.entity_id == entity_id,
            JournalEntry.entry_date >= start,
            JournalEntry.entry_date <= end,
            Account.report_section.in_(PNL_SECTIONS),
        )
    )
    loaded: list[ActivityLine] = []
    attributed_revenue = 0
    unassigned_revenue = 0
    mapped_closings = 0
    seen_closings: set[int] = set()
    for line, account, entry in rows:
        closing = closings.get(entry.id)
        segment = None
        attributed = False
        if closing is not None:
            matched = match_agent(index, closing.agent_name)
            if matched is not None:
                segment = matched.segment
                attributed = True
                if closing.id not in seen_closings:
                    mapped_closings += 1
            else:
                segment = _stream_segment(closing.stream)
            seen_closings.add(closing.id)
        if segment is None:
            matched = match_agent(index, line.payee)
            if matched is not None:
                segment = matched.segment
                attributed = True
        if segment is None:
            segment = _account_segment(account.code)
        signed = _signed(account, line.debit_cents, line.credit_cents)
        if account.report_section == "income":
            if attributed or segment in {"core", "soi"}:
                attributed_revenue += signed
            else:
                unassigned_revenue += signed
        loaded.append(
            ActivityLine(
                account=account,
                cents=signed,
                payee=line.payee,
                memo=line.memo or entry.memo,
                entry_id=entry.id,
                segment=segment,
                attributed=attributed,
            )
        )
    meta = {
        "roster_count": len(roster_rows),
        "active_roster_count": sum(1 for row in roster_rows if row.active),
        "closing_count": len(seen_closings),
        "mapped_closings": mapped_closings,
        "attributed_revenue_cents": attributed_revenue,
        "unassigned_revenue_cents": unassigned_revenue,
    }
    if team_segment == "all":
        return loaded, meta
    # Shared operating expenses stay visible, but revenue and COS stay on the segment.
    kept: list[ActivityLine] = []
    for row in loaded:
        section = row.account.report_section
        if section in {"income", "cogs"}:
            if row.segment == team_segment:
                kept.append(row)
        else:
            kept.append(row)
    return kept, meta


def _accumulate(lines: list[ActivityLine], *, business: bool) -> BucketSet:
    buckets = BucketSet()
    below: dict[str, dict] = {}

    def add_below(code: str, label: str, cents: int, section: str) -> None:
        row = below.setdefault(
            code, {"code": code, "label": label, "cents": 0, "section": section}
        )
        row["cents"] += cents

    for line in lines:
        account = line.account
        code = account.code
        section = account.report_section
        cents = line.cents
        if _is_pass_through(code, account.path, line.payee, line.memo):
            if business:
                add_below(code, "Pass-through referral wire", cents, section)
                continue
        if section == "income":
            buckets.revenue += cents
            if code in UNCATEGORIZED_INCOME:
                buckets.uncategorized_income += cents
            continue
        if section == "cogs":
            bucket = _cos_bucket(code)
            if bucket == "referral_fees":
                buckets.referral_fees += cents
            elif bucket == "broker_cost":
                buckets.broker_cost += cents
            elif code in AGENT_SPLIT_CODES:
                buckets.agent_splits += cents
            else:
                buckets.other_cos += cents
            continue
        if section == "expense":
            if _is_owner_pay(code):
                buckets.owner_pay += cents
                if not business:
                    buckets.people += cents
                continue
            bucket = _opex_bucket(code)
            if bucket == "lead_gen":
                buckets.lead_gen += cents
            elif bucket == "people":
                buckets.people += cents
            else:
                buckets.overhead += cents
            if code == "exp.ask":
                buckets.ask_expenses += cents
            continue
        if section == "other_income":
            buckets.other_income += cents
            label = BELOW_THE_LINE_INCOME.get(code, account.name)
            add_below(code, label, cents, section)
            continue
        if section == "other_expense":
            buckets.other_expense += cents
            label = BELOW_THE_LINE_EXPENSE.get(code, account.name)
            add_below(code, label, cents, section)
    buckets.below_the_line = [below[key] for key in sorted(below)]
    if business:
        # Other income and expense stay off the operating buckets.
        pass
    return buckets


def _view_payload(buckets: BucketSet, *, business: bool) -> dict:
    revenue = buckets.revenue
    people = buckets.people
    opex = buckets.operating_expenses
    nop = buckets.net_operating_profit
    payload = {
        "revenue": _money(buckets.revenue, revenue),
        "cost_of_sale": {
            "total": _money(buckets.cost_of_sale, revenue),
            "agent_splits": _money(buckets.agent_splits, revenue),
            "referral_fees": _money(buckets.referral_fees, revenue),
            "broker_cost": _money(buckets.broker_cost, revenue),
            "other": _money(buckets.other_cos, revenue),
        },
        "gross_profit": _money(buckets.gross_profit, revenue),
        "operating_expenses": {
            "total": _money(opex, revenue),
            "lead_gen": _money(buckets.lead_gen, revenue),
            "people": _money(people, revenue),
            "overhead": _money(buckets.overhead, revenue),
        },
        "net_operating_profit": _money(nop, revenue),
        "owner_pay": _money(buckets.owner_pay, revenue),
        "other_income": _money(buckets.other_income, revenue),
        "other_expense": _money(buckets.other_expense, revenue),
        "net_income": _money(buckets.net_income if not business else nop, revenue),
        "uncategorized_income_cents": buckets.uncategorized_income,
        "ask_expenses_cents": buckets.ask_expenses,
    }
    if business:
        payload["net_income"] = _money(nop, revenue)
        payload["below_the_line"] = buckets.below_the_line
    return payload


def data_readiness(tax: BucketSet) -> dict:
    revenue = tax.revenue
    uncat = tax.uncategorized_income
    uncat_pct = _pct(uncat, revenue) or 0.0
    cos = tax.cost_of_sale
    cos_pct = _pct(cos, revenue)
    reasons: list[str] = []
    if revenue > 0 and uncat_pct > UNCATEGORIZED_GATE_PCT:
        reasons.append(
            f"Uncategorized income is {uncat_pct:.1f}% of revenue, above the 20% gate."
        )
    if revenue > 0 and (cos == 0 or (cos_pct is not None and cos_pct < NEAR_ZERO_COS_PCT)):
        reasons.append("Cost of sale is missing or near zero while revenue is posted.")
    if reasons:
        return {
            "status": "expenses_only",
            "uncategorized_income_cents": uncat,
            "uncategorized_income_pct": uncat_pct,
            "reason": " ".join(reasons),
            "label": "Expenses Only — Commissions Not Yet Categorized",
        }
    if revenue <= 0:
        return {
            "status": "missing_closings",
            "uncategorized_income_cents": uncat,
            "uncategorized_income_pct": uncat_pct,
            "reason": "No commission income is posted for this period. Load closings before treating the month as ready.",
            "label": "Missing closings ($0 income)",
        }
    return {
        "status": "ready",
        "uncategorized_income_cents": uncat,
        "uncategorized_income_pct": uncat_pct,
        "reason": "",
        "label": "Ready",
    }


def _status_splits(pct: float | None) -> dict:
    if pct is None:
        return {"status": "n/a", "label": "No revenue"}
    if pct <= 45:
        return {"status": "healthy", "label": "Healthy (≤ 45%)"}
    if pct <= 50:
        return {"status": "normal", "label": "Normal (45–50%)"}
    return {"status": "watch", "label": "Watch / high (> 50%)"}


def _status_referrals(pct: float | None, cents: int, revenue: int) -> dict:
    upside = 0
    if revenue > 0 and pct is not None and pct > 10:
        upside = cents - round(revenue * 0.10)
    if pct is None:
        return {"status": "n/a", "label": "No revenue", "upside_cents": 0}
    if pct <= 10:
        return {"status": "healthy", "label": "Target (≤ 10%)", "upside_cents": 0}
    if pct <= 15:
        return {
            "status": "goal",
            "label": "Inside 15% goal, above 10% target",
            "upside_cents": max(upside, 0),
        }
    return {
        "status": "red",
        "label": "Red flag (> 15%)",
        "upside_cents": max(upside, 0),
    }


def _status_broker(pct: float | None) -> dict:
    if pct is None:
        return {"status": "n/a", "label": "No revenue"}
    if pct <= 8:
        label = "Healthy (≤ 8%)"
        if 5 <= pct <= 8:
            label = "Normal (5–8%)"
        return {"status": "healthy", "label": label}
    return {"status": "watch", "label": "Above 8%"}


def _status_opex(pct: float | None) -> dict:
    if pct is None:
        return {"status": "n/a", "label": "No revenue"}
    if pct < 25:
        return {
            "status": "underspend",
            "label": "Underspending — room to invest in lead gen",
        }
    if pct > 32:
        return {"status": "overspend", "label": "Overspending"}
    return {"status": "healthy", "label": "Around the 30% benchmark"}


def _status_bucket_10(pct: float | None) -> dict:
    if pct is None:
        return {"status": "n/a", "label": "No revenue"}
    if pct < 7:
        return {"status": "low", "label": "Below the ~10% bucket"}
    if pct > 13:
        return {"status": "high", "label": "Above the ~10% bucket"}
    return {"status": "healthy", "label": "Around 10%"}


def _status_profit(pct: float | None) -> dict:
    if pct is None:
        return {"status": "n/a", "label": "No revenue"}
    if pct >= 20:
        return {"status": "healthy", "label": "At or above the ~20% target"}
    if pct >= 15:
        return {"status": "watch", "label": "Below the ~20% target"}
    return {"status": "red", "label": "Well below the ~20% target"}


def benchmarks_for(business: BucketSet, *, comparable: bool) -> dict:
    revenue = business.revenue
    splits_pct = _pct(business.agent_splits, revenue)
    referral_pct = _pct(business.referral_fees, revenue)
    broker_pct = _pct(business.broker_cost, revenue)
    opex_pct = _pct(business.operating_expenses, revenue)
    lead_pct = _pct(business.lead_gen, revenue)
    people_pct = _pct(business.people, revenue)
    overhead_pct = _pct(business.overhead, revenue)
    profit_pct = _pct(business.net_operating_profit, revenue)
    payload = {
        "agent_splits": {**_status_splits(splits_pct), "pct": splits_pct, "benchmark": "<= 45% healthy; 45-50% normal; > 50% watch"},
        "referral_fees": {
            **_status_referrals(referral_pct, business.referral_fees, revenue),
            "pct": referral_pct,
            "benchmark": "<= 10% target; <= 15% goal; > 15% red flag",
        },
        "broker_cost": {**_status_broker(broker_pct), "pct": broker_pct, "benchmark": "5-8% normal; <= 8% healthy"},
        "operating_expenses": {**_status_opex(opex_pct), "pct": opex_pct, "benchmark": "~30% total"},
        "lead_gen": {**_status_bucket_10(lead_pct), "pct": lead_pct, "benchmark": "~10%"},
        "people": {**_status_bucket_10(people_pct), "pct": people_pct, "benchmark": "~10%"},
        "overhead": {**_status_bucket_10(overhead_pct), "pct": overhead_pct, "benchmark": "~10%"},
        "net_profit": {**_status_profit(profit_pct), "pct": profit_pct, "benchmark": "~20% Business View"},
        "comparable": comparable,
    }
    if not comparable:
        payload["net_profit"] = {
            "status": "n/a",
            "label": "Not comparable while the segment filter leaves operating expenses team-wide",
            "pct": profit_pct,
            "benchmark": "~20% Business View",
        }
    return payload


def _fmt_pct(pct: float | None) -> str:
    if pct is None:
        return "n/a"
    return f"{pct:.1f}%"


def _fmt_dollars(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    whole, frac = divmod(abs(cents), 100)
    return f"{sign}${whole:,}.{frac:02d}"


def build_narrative(
    *,
    readiness: dict,
    tax: BucketSet,
    business: BucketSet,
    marks: dict,
    adjustments: list[dict],
    segment_note: str | None,
) -> dict:
    sections: list[dict] = []
    actions: list[str] = []

    if readiness["status"] == "missing_closings":
        sections.append(
            {
                "id": "readiness",
                "title": "Data readiness",
                "body": (
                    "Missing closings ($0 income). "
                    f"{readiness['reason']} Do not read this month as a finished close."
                ),
            }
        )
        actions.append("Load the month's closings, then rebuild the P&L review.")
        text = " ".join(section["body"] for section in sections)
        return {"sections": sections, "action_items": actions[:3], "text": text}

    if readiness["status"] == "expenses_only":
        sections.append(
            {
                "id": "readiness",
                "title": "Data readiness",
                "body": (
                    "Expenses Only — Commissions Not Yet Categorized. "
                    f"{readiness['reason']} Do not read gross margin or net margin off this page. "
                    "The operating expenses are usable. The commission side is not."
                ),
            }
        )
        sections.append(
            {
                "id": "expenses",
                "title": "What you can read today",
                "body": (
                    f"Lead gen is {_fmt_dollars(business.lead_gen)}, "
                    f"People is {_fmt_dollars(business.people)} after pulling owner pay out, "
                    f"and Overhead is {_fmt_dollars(business.overhead)}. "
                    f"Owner pay sitting in the books is {_fmt_dollars(business.owner_pay)}. "
                    "Clean the commission coding before anyone talks about a 20% profit target."
                ),
            }
        )
        if tax.uncategorized_income:
            actions.append(
                "Categorize Uncategorized Commission Income and Ask Income before the next review."
            )
        if tax.cost_of_sale == 0 or (
            tax.revenue and (_pct(tax.cost_of_sale, tax.revenue) or 0) < NEAR_ZERO_COS_PCT
        ):
            actions.append(
                "Post the missing cost of sale — agent splits, referral fees, and broker cost — so gross profit is real."
            )
        if tax.ask_expenses:
            actions.append("Clear Ask Expenses. Those dollars are still sitting in a holding account.")
        if not actions:
            actions.append("Finish commission categorization, then rerun this review.")
        text = " ".join(section["body"] for section in sections)
        return {"sections": sections, "action_items": actions[:3], "text": text}

    sections.append(
        {
            "id": "readiness",
            "title": "Data readiness",
            "body": (
                "Commissions are categorized enough to read margins. "
                f"Uncategorized income is {_fmt_pct(readiness['uncategorized_income_pct'])} of revenue."
            ),
        }
    )
    adj_bits = []
    if business.owner_pay:
        adj_bits.append(f"owner pay of {_fmt_dollars(business.owner_pay)} moved out of People")
    below_income = sum(
        row["cents"] for row in business.below_the_line if row["section"] == "other_income"
    )
    below_expense = sum(
        row["cents"] for row in business.below_the_line if row["section"] == "other_expense"
    )
    if below_income or below_expense:
        adj_bits.append(
            "below-the-line items kept off the operating business "
            f"({_fmt_dollars(below_income)} other income, {_fmt_dollars(below_expense)} other expense)"
        )
    adj_text = "; ".join(adj_bits) if adj_bits else "no owner-pay or below-the-line adjustments this period"
    sections.append(
        {
            "id": "headline",
            "title": "Tax View vs Business View",
            "body": (
                f"Tax View net income is {_fmt_dollars(tax.net_income)} "
                f"({_fmt_pct(_pct(tax.net_income, tax.revenue))} of tax revenue). "
                f"Business View operating profit is {_fmt_dollars(business.net_operating_profit)} "
                f"({_fmt_pct(_pct(business.net_operating_profit, business.revenue))} of operating revenue). "
                f"The gap is {adj_text}."
            ),
        }
    )
    sections.append(
        {
            "id": "cos",
            "title": "Cost of sale",
            "body": (
                f"Agent splits are {_fmt_pct(marks['agent_splits']['pct'])} — {marks['agent_splits']['label']}. "
                f"Referral fees are {_fmt_pct(marks['referral_fees']['pct'])} — {marks['referral_fees']['label']}. "
                f"Broker cost is {_fmt_pct(marks['broker_cost']['pct'])} — {marks['broker_cost']['label']}. "
                + (
                    f"Moving referrals toward 10% is worth {_fmt_dollars(marks['referral_fees']['upside_cents'])} of margin."
                    if marks["referral_fees"].get("upside_cents")
                    else "Referral drag is inside the 10% target."
                )
            ),
        }
    )
    sections.append(
        {
            "id": "opex",
            "title": "Operating expenses",
            "body": (
                f"Operating expenses are {_fmt_pct(marks['operating_expenses']['pct'])} of revenue "
                f"against a ~30% benchmark — {marks['operating_expenses']['label']}. "
                f"Lead gen {_fmt_pct(marks['lead_gen']['pct'])}, "
                f"People {_fmt_pct(marks['people']['pct'])}, "
                f"Overhead {_fmt_pct(marks['overhead']['pct'])}, "
                "against the 10/10/10 split. "
                f"Business View net profit is {_fmt_pct(marks['net_profit']['pct'])} "
                f"against the ~20% target — {marks['net_profit']['label']}."
            ),
        }
    )
    if segment_note:
        sections.append({"id": "segment", "title": "Team segment", "body": segment_note})

    if tax.uncategorized_income:
        actions.append("Finish coding leftover uncategorized commission income.")
    if marks["referral_fees"]["status"] in {"goal", "red"}:
        actions.append(
            "Cut referral drag toward 10%. "
            f"That is {_fmt_dollars(marks['referral_fees']['upside_cents'])} of margin on this revenue."
        )
    if marks["agent_splits"]["status"] == "watch":
        actions.append("Agent splits are over 50%. Review the split schedule before adding headcount.")
    if marks["operating_expenses"]["status"] == "underspend":
        actions.append("Operating expenses are under 25%. There is room to invest in lead gen.")
    if marks["operating_expenses"]["status"] == "overspend":
        actions.append("Operating expenses are over 32%. Find the leak before adding spend.")
    if business.ask_expenses:
        actions.append("Recode Ask Expenses. Contractor and card items in that bucket distort People and Overhead.")
    if marks["lead_gen"]["status"] == "low" and marks["operating_expenses"]["status"] != "overspend":
        actions.append("Lead gen is light versus the ~10% bucket. That is the first place to put spare operating dollars.")
    if not actions:
        actions.append("Hold the current mix. Recheck splits, referrals, and the 10/10/10 expenses next period.")

    # Keep the coaching card to the top three concrete items.
    seen: list[str] = []
    for item in actions:
        if item not in seen:
            seen.append(item)
    text = " ".join(section["body"] for section in sections)
    return {"sections": sections, "action_items": seen[:3], "text": text}


def _adjustments(tax: BucketSet, business: BucketSet) -> list[dict]:
    rows: list[dict] = []
    if tax.owner_pay:
        rows.append(
            {
                "kind": "owner_pay",
                "label": "Mike & Molly owner pay removed from People",
                "cents": tax.owner_pay,
                "from_bucket": "people",
                "to_bucket": "owner_pay",
            }
        )
    for item in business.below_the_line:
        rows.append(
            {
                "kind": "below_the_line",
                "label": item["label"],
                "code": item["code"],
                "cents": item["cents"],
                "section": item["section"],
            }
        )
    return rows


def _reconcile(tax: BucketSet, business: BucketSet) -> dict:
    # Tax operating profit + owner pay = Business operating profit,
    # because below-the-line items already sit outside operating revenue/expense.
    expected = tax.net_operating_profit + tax.owner_pay
    actual = business.net_operating_profit
    return {
        "tax_net_income_cents": tax.net_income,
        "tax_net_operating_profit_cents": tax.net_operating_profit,
        "owner_pay_cents": tax.owner_pay,
        "business_net_operating_profit_cents": actual,
        "expected_business_nop_cents": expected,
        "ties": expected == actual,
        "tax_revenue_cents": tax.revenue,
        "business_revenue_cents": business.revenue,
        "revenue_ties": tax.revenue == business.revenue,
    }


def _segment_note(team_segment: str, meta: dict) -> str | None:
    if meta["roster_count"] == 0:
        return (
            "No agent roster is loaded yet. All revenue is currently bundled until agents are assigned."
        )
    if meta["attributed_revenue_cents"] == 0 and meta["unassigned_revenue_cents"] == 0:
        return None
    if meta["mapped_closings"] == 0:
        return (
            "Roster is loaded, but closings are not tagged to those agents yet. "
            "All revenue is currently bundled until agents are assigned on the files."
        )
    if team_segment != "all":
        return (
            "Revenue and cost of sale follow the Core / SOI filter. "
            "Operating expenses stay team-wide because they are not tagged by agent."
        )
    if meta["unassigned_revenue_cents"]:
        return (
            "Some revenue is still unassigned to a roster agent. "
            "Core and SOI filters will leave that bundled income out."
        )
    return None


def _period_block(
    session: Session,
    entity_id: int,
    start: date,
    end: date,
    team_segment: str,
) -> dict:
    lines, meta = _load_lines(session, entity_id, start, end, team_segment)
    tax = _accumulate(lines, business=False)
    business = _accumulate(lines, business=True)
    readiness_source, _ = _load_lines(session, entity_id, start, end, "all")
    readiness = data_readiness(_accumulate(readiness_source, business=False))
    comparable = team_segment == "all"
    marks = benchmarks_for(business, comparable=comparable)
    adjustments = _adjustments(tax, business)
    note = _segment_note(team_segment, meta)
    narrative = build_narrative(
        readiness=readiness,
        tax=tax,
        business=business,
        marks=marks,
        adjustments=adjustments,
        segment_note=note,
    )
    return {
        "start_date": start.isoformat(),
        "end_date": end.isoformat(),
        "tax": _view_payload(tax, business=False),
        "business": _view_payload(business, business=True),
        "adjustments": adjustments,
        "reconciliation": _reconcile(tax, business),
        "benchmarks": marks,
        "narrative": narrative,
        "data_readiness": readiness,
        "segment_meta": meta,
        "segment_note": note,
    }


def build_pnl_review(
    session: Session,
    entity: Entity,
    *,
    period: str = "month",
    start_date: str | None = None,
    end_date: str | None = None,
    team_segment: str = "all",
    as_of: str | None = None,
) -> dict:
    segment = (team_segment or "all").strip().lower()
    if segment not in SEGMENTS:
        raise BooksError("team_segment must be all, core, or soi")
    today = _parse_date(as_of, "as_of") or date.today()
    start, end, kind = resolve_period(period, start_date, end_date, today)
    ytd_start, ytd_end = ytd_bounds(end)
    selected = _period_block(session, entity.id, start, end, segment)
    ytd = (
        selected
        if (ytd_start, ytd_end) == (start, end)
        else _period_block(session, entity.id, ytd_start, ytd_end, segment)
    )
    return {
        "legal_name": entity.legal_name,
        "dba": entity.dba,
        "period": kind,
        "team_segment": segment,
        "start_date": start.isoformat(),
        "end_date": end.isoformat(),
        "as_of": today.isoformat(),
        "data_readiness": selected["data_readiness"],
        "selected": selected,
        "ytd": ytd,
        "segment_note": selected["segment_note"],
        "basis_note": (
            "Tax View is the posted ledger. Business View pulls owner pay out of People "
            "and keeps below-the-line income and expense off the operating business. "
            "Internal management report; not an audit, review, or compilation."
        ),
    }
