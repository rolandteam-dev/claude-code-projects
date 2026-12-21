"""Parse a pdftotext Profit & Loss Detail into sn_line totals and optional history rules.

The parser is intentionally strict about money and loose about layout. It is
meant for a local text export, not for files committed to git.

Two Simple Numbers layouts are supported:
- 2024–early 2025: MM/DD/YYYY dates, Memo/Description is the bank/card text
- late 2025–2026: YYYY-MM-DD dates, with separate Name and Memo/Description columns
"""

from __future__ import annotations

import re

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.engine import categorize_txn
from ledger.categorize.normalize import merchant_key
from ledger.coa import ASK_CODES
from ledger.config import Settings, load_settings
from ledger.models import Account, Entity, RawTxn, Rule, SnLine
from ledger.money import parse_dollars

_MONEY = re.compile(r"-?\$?\(?\d{1,3}(?:,\d{3})*\.\d{2}\)?|-?\$?\d+\.\d{2}")
_DATE_MDY = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})\b\s*(.*)$")
_DATE_ISO = re.compile(r"^(\d{4})-(\d{2})-(\d{2})\b\s*(.*)$")
_TOTAL_FOR = re.compile(
    r"^Total for (.+?)(?:\s+with sub-accounts)?\s+(" + _MONEY.pattern + r")(?:\s+-)?\s*$",
    re.IGNORECASE,
)
_TOTAL = re.compile(
    r"^Total (Income|Cost of Goods Sold|Expenses|Other Income|Other Expenses)\s+("
    + _MONEY.pattern
    + r")(?:\s+-)?\s*$",
    re.IGNORECASE,
)
_SECTION_PREFIXES = (
    "Ordinary Income/Expenses:",
    "Ordinary Income/Expense:",
    "Income:",
    "Cost of Goods Sold:",
    "Expenses:",
    "Other Income:",
    "Other Expenses:",
)
_TXN_TYPES = (
    "Credit Card Credit",
    "Credit Card",
    "Journal Entry",
    "Sales Receipt",
    "Expense",
    "Deposit",
    "Transfer",
    "Payment",
    "Invoice",
    "Debit",
    "Credit",
    "Check",
    "Bill",
    "CHK",
)
_TXN_TYPE = re.compile(
    r"^(?:" + "|".join(re.escape(item) for item in _TXN_TYPES) + r")\b\s*",
    re.IGNORECASE,
)
_NUM = re.compile(r"^(?:MSR-\d{4}-\d{2}-\d{2,}|\d{3,6})\b\s*", re.IGNORECASE)
_SPLIT_TAIL = re.compile(
    r"(?:"
    r"WF (?:Business Checking|Company Card|Payroll|Charity)(?:\s*\(\d{4}\))?|"
    r"AMEX Business Platinum CC(?:\s*-?\s*\d+)?|"
    r"-Split-|"
    r"\(\d{4}\)|"
    r"-\d{4,5}"
    r")\s*$",
    re.IGNORECASE,
)
_PAGE_HEADER = re.compile(r"\bDate\b.*\bAmount\b", re.IGNORECASE)
_BANK_OR_SPLIT = re.compile(
    r"(?:\bWF (?:Business Checking|Company Card|Payroll|Charity|"
    r"Initiate Business Checking|Signify Business Essential Card)\b|"
    r"\bAMEX Business Platinum CC\b|-Split-)",
    re.IGNORECASE,
)
_STREET_ADDRESS = re.compile(
    r"^\d+\s+\S+.*\b(?:Way|Ave|Avenue|St|Street|Lane|Ln|Blvd|Boulevard|"
    r"Dr|Drive|Ct|Court|Rd|Road|Cir|Circle|Pl|Place|Pkwy|Parkway)\b",
    re.IGNORECASE,
)
_ACCOUNT_PATH_MAX = 500
_SKIP_LINE = re.compile(
    r"^(Cash Basis\b|Accrual Basis\b|Profit and Loss Detail\b|Ordinary Income/Expenses\b|"
    r"Ordinary Income/Expense\b|-- \d+ of \d+ --|"
    r"Page\s+\d+(?:\s+of\s+\d+)?$|"
    r"\d+\s+of\s+\d+$|"
    r"(?:January|February|March|April|May|June|July|August|September|October|November|December)"
    r"\s+\d{4}$)",
    re.IGNORECASE,
)
_PAGE_MARKER = re.compile(
    r"^(?:--\s*)?(?:page\s+)?\d+(?:\s+of\s+\d+)?(?:\s*--)?$",
    re.IGNORECASE,
)
_OPEN_STATUSES = {"unreviewed", "suggested", "needs_closing"}
_PNL_SECTIONS = {"income", "cogs", "expense", "other_income", "other_expense"}


def _strip_known_prefix(path: str) -> str:
    changed = True
    while changed and path:
        changed = False
        for prefix in _SECTION_PREFIXES:
            if path.startswith(prefix):
                path = path[len(prefix) :]
                changed = True
                break
    return path


_TOTAL_SECTION = {
    "income": "Income",
    "cost of goods sold": "Cost of Goods Sold",
    "expenses": "Expenses",
    "other income": "Other Income",
    "other expenses": "Other Expenses",
}


def _collapse(line: str) -> str:
    return " ".join(line.split())


def _parse_date_line(line: str) -> tuple[str, str] | None:
    iso = _DATE_ISO.match(line)
    if iso:
        return f"{iso.group(1)}-{iso.group(2)}-{iso.group(3)}", iso.group(4)
    mdy = _DATE_MDY.match(line)
    if mdy:
        month = int(mdy.group(1))
        day = int(mdy.group(2))
        year = int(mdy.group(3))
        return f"{year:04d}-{month:02d}-{day:02d}", mdy.group(4)
    return None


def _is_split_header(header: str) -> bool:
    if header in {"-Split-", "Split"}:
        return True
    if header.startswith("WF ") or header.startswith("AMEX "):
        return True
    return bool(re.fullmatch(r"-?\d{4,5}", header))


def _looks_like_txn_text(line: str) -> bool:
    """True for dates, amounts, memos, bank/split tails, and property-address wraps."""
    if not line or _parse_date_line(line) or _MONEY.search(line):
        return True
    header = line.strip(" -:")
    if not header:
        return True
    if _is_split_header(header) or _BANK_OR_SPLIT.search(header):
        return True
    if header[0].isdigit() or _STREET_ADDRESS.search(header):
        return True
    if _TXN_TYPE.match(header):
        return True
    return False


def _clean_account_path(path: str, names: set[str]) -> str:
    """Drop chained description segments and keep the path inside VARCHAR(500)."""
    parts: list[str] = []
    for raw in path.split(":"):
        part = raw.strip()
        if not part:
            continue
        if part in names or (
            not _looks_like_txn_text(part) and _looks_like_account_header(part, names)
        ):
            parts.append(part)
    cleaned = ":".join(parts)
    if len(cleaned) <= _ACCOUNT_PATH_MAX:
        return cleaned
    kept: list[str] = []
    size = 0
    for part in reversed(parts):
        extra = len(part) if not kept else len(part) + 1
        if size + extra > _ACCOUNT_PATH_MAX:
            break
        kept.append(part)
        size += extra
    if kept:
        return ":".join(reversed(kept))
    return parts[-1][:_ACCOUNT_PATH_MAX] if parts else ""


def _mixed_case_name(value: str) -> bool:
    letters = [ch for ch in value if ch.isalpha()]
    if not letters:
        return False
    return any(ch.islower() for ch in letters) and any(ch.isupper() for ch in letters)


def _bank_memo(value: str) -> bool:
    letters = [ch for ch in value if ch.isalpha()]
    if len(letters) < 3:
        return False
    upper = sum(1 for ch in letters if ch.isupper())
    return (upper / len(letters)) >= 0.8


def prefer_bank_memo(text: str) -> str:
    """Keep Memo/Description (bank/card text). Drop a leading QBO Name when both are present."""
    tokens = text.split()
    if len(tokens) < 2:
        return text.strip()
    if _bank_memo(text):
        return text.strip()
    for index in range(1, len(tokens)):
        rest = " ".join(tokens[index:])
        prefix = " ".join(tokens[:index])
        if _bank_memo(rest) and not _bank_memo(prefix):
            return rest
    for width in range(1, min(5, len(tokens))):
        prefix = " ".join(tokens[:width])
        rest = " ".join(tokens[width:])
        if _mixed_case_name(prefix) and _bank_memo(rest):
            return rest
    return text.strip()


def _strip_split(text: str) -> str:
    cleaned = text.strip()
    while cleaned:
        nxt = _SPLIT_TAIL.sub("", cleaned).strip(" -")
        if nxt == cleaned:
            break
        cleaned = nxt
    return cleaned


def _strip_page_noise(text: str) -> str:
    cleaned = text.strip()
    cleaned = re.sub(r"^(?:page\s+)?\d+(?:\s+of\s+\d+)?\s+", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s+(?:page\s+)?\d+\s+of\s+\d+$", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bAMEX\b$", "", cleaned, flags=re.IGNORECASE).strip(" -")
    return cleaned.strip()


def vendor_text(memo: str) -> str:
    body = memo.strip()
    body = _TXN_TYPE.sub("", body).strip()
    body = _NUM.sub("", body).strip()
    body = _strip_split(body)
    body = _strip_page_noise(body)
    body = prefer_bank_memo(body)
    body = _strip_page_noise(body)
    # Wrapped layout lines can leave a QBO Name in the middle of the bank memo.
    tokens = body.split()
    cleaned: list[str] = []
    i = 0
    while i < len(tokens):
        dropped = False
        for width in range(1, min(4, len(tokens) - i)):
            chunk = tokens[i : i + width]
            name = " ".join(chunk)
            if not _mixed_case_name(name):
                continue
            around = " ".join(tokens[:i] + tokens[i + width :])
            if _bank_memo(around) and merchant_key(name) and merchant_key(name) in merchant_key(around):
                i += width
                dropped = True
                break
        if not dropped:
            cleaned.append(tokens[i])
            i += 1
    return " ".join(cleaned).strip()


def payee_from_memo(memo: str) -> str:
    return merchant_key(vendor_text(memo))


def _is_page_marker(line: str) -> bool:
    return bool(_PAGE_MARKER.match(line) or _SKIP_LINE.match(line))


def _looks_like_account_header(line: str, names: set[str]) -> bool:
    if not line or _parse_date_line(line) or _MONEY.search(line):
        return False
    header = line.strip(" -:")
    if not header or _is_split_header(header):
        return False
    if header in names:
        return True
    if _looks_like_txn_text(line) or "," in header:
        return False
    if _bank_memo(header):
        return False
    letters = [ch for ch in header if ch.isalpha()]
    return bool(letters) and _mixed_case_name(header) and len(header) <= 80


def _is_structural(line: str, names: set[str]) -> bool:
    if not line or _PAGE_HEADER.search(line) or _is_page_marker(line):
        return True
    if _TOTAL_FOR.match(line) or _TOTAL.match(line):
        return True
    header = _MONEY.sub("", line).strip(" -:")
    if header in names and not _is_split_header(header):
        return True
    return _looks_like_account_header(line, names)


def _coalesce(text: str, names: set[str]) -> list[str]:
    """Join wrapped memo lines so each transaction is one logical row."""
    logical: list[str] = []
    prefix: list[str] = []
    current_date: str | None = None
    current_rest: list[str] = []
    current_tail = ""

    def flush_current() -> None:
        nonlocal current_date, current_rest, current_tail
        if current_date is not None:
            logical.append(" ".join([current_date, *current_rest, current_tail]).strip())
            current_date = None
            current_rest = []
            current_tail = ""

    for raw in text.splitlines():
        line = _collapse(raw)
        if not line or _is_page_marker(line) or _PAGE_HEADER.search(line):
            continue
        dated = _parse_date_line(line)
        if dated:
            flush_current()
            current_date = dated[0]
            rest = dated[1]
            amounts = list(_MONEY.finditer(rest))
            if amounts:
                amount_match = amounts[-2] if len(amounts) >= 2 else amounts[-1]
                body = vendor_text(rest[: amount_match.start()].strip())
                current_tail = rest[amount_match.start() :].strip()
                current_rest = prefix + ([body] if body else [])
            else:
                current_tail = ""
                current_rest = prefix + ([vendor_text(rest)] if rest else [])
            prefix = []
            continue
        if (
            current_date is None
            and logical
            and logical[-1].lower().startswith("total for")
            and not (_TOTAL_FOR.match(logical[-1]) or _TOTAL.match(logical[-1]))
        ):
            logical[-1] = f"{logical[-1]} {line}"
            continue
        header = _MONEY.sub("", line).strip(" -:")
        is_total = bool(
            _TOTAL_FOR.match(line) or _TOTAL.match(line) or line.lower().startswith("total for")
        )
        is_known_header = header in names and not _is_split_header(header)
        if is_total or _is_structural(line, names):
            # A QBO Name / account label can wrap into an unfinished transaction.
            if current_date is not None and not current_tail and not _MONEY.search(line):
                continue
            # Wrapped memos and property-address lines stay on the open transaction.
            if current_date is not None and not is_total and not is_known_header:
                current_rest.append(line)
                continue
            flush_current()
            prefix = []
            logical.append(line)
            continue
        if _is_split_header(header) or _BANK_OR_SPLIT.search(line):
            if current_date is not None:
                current_rest.append(line)
            elif not _is_split_header(header):
                prefix.append(line)
            continue
        if current_date is not None:
            current_rest.append(line)
        else:
            prefix.append(line)
    flush_current()
    return logical


def extract_detail_section(text: str) -> str:
    """Keep the last P&L Detail section so a full monthly PDF export can be imported."""
    idx = -1
    for marker in ("Profit and Loss Detail (last month)", "Profit and Loss Detail"):
        found = text.rfind(marker)
        if found > idx:
            idx = found
    return text[idx:] if idx >= 0 else text


def parse_detail(text: str, names: set[str]) -> dict:
    text = extract_detail_section(text)
    stack: list[str] = []
    totals: dict[str, int] = {}
    transactions: list[dict] = []
    for line in _coalesce(text, names):
        if not line or _PAGE_HEADER.search(line) or _is_page_marker(line):
            continue
        total_for = _TOTAL_FOR.match(line)
        if total_for:
            name = total_for.group(1).strip()
            if name.lower().endswith(" with sub-accounts"):
                name = name[: -len(" with sub-accounts")].strip()
            elif name.lower().endswith(" with"):
                name = name[: -len(" with")].strip()
            amount = parse_dollars(total_for.group(2))
            path = _clean_account_path(_strip_known_prefix(":".join(stack)), names)
            if path:
                totals[path] = amount
            if stack and stack[-1] == name:
                stack.pop()
            elif name in stack:
                while stack and stack[-1] != name:
                    stack.pop()
                if stack:
                    stack.pop()
            continue
        total = _TOTAL.match(line)
        if total:
            section = _TOTAL_SECTION[total.group(1).lower()]
            totals[f"Total {section}"] = parse_dollars(total.group(2))
            if section in stack:
                while stack and stack[-1] != section:
                    stack.pop()
                if stack:
                    stack.pop()
            continue
        dated = _parse_date_line(line)
        if dated and stack:
            when, rest = dated
            # Coalesced rows store ISO dates even when the source used MM/DD/YYYY.
            amounts = list(_MONEY.finditer(rest))
            if not amounts:
                continue
            amount_match = amounts[-2] if len(amounts) >= 2 else amounts[-1]
            memo = vendor_text(rest[: amount_match.start()].strip())
            path = _clean_account_path(_strip_known_prefix(":".join(stack)), names)
            transactions.append(
                {
                    "date": when,
                    "memo": memo,
                    "amount_cents": parse_dollars(amount_match.group(0)),
                    "path": path,
                }
            )
            continue
        header = _MONEY.sub("", line).strip(" -:")
        if _looks_like_txn_text(line) and header not in names:
            continue
        if (header in names or _looks_like_account_header(line, names)) and not _is_split_header(
            header
        ):
            if not stack or stack[-1] != header:
                stack.append(header)
    return {"totals": totals, "transactions": transactions}


def resolve_account(by_path: dict[str, Account], accounts: list[Account], path: str) -> Account | None:
    exact = by_path.get(path)
    if exact is not None:
        return exact
    parts = [part for part in path.split(":") if part]
    if not parts:
        return None
    scored: list[tuple[int, Account]] = []
    for account in accounts:
        chart = [part for part in account.path.split(":") if part]
        suffix = 0
        for left, right in zip(reversed(parts), reversed(chart)):
            if left != right:
                break
            suffix += 1
        if suffix == 0:
            continue
        shared = len(set(parts) & set(chart))
        scored.append((suffix * 10 + shared, account))
    if not scored:
        return None
    scored.sort(key=lambda item: item[0], reverse=True)
    if len(scored) > 1 and scored[0][0] == scored[1][0]:
        return None
    return scored[0][1]


def recategorize_open(
    session: Session,
    entity: Entity,
    settings: Settings | None = None,
) -> int:
    settings = settings or load_settings()
    rows = session.scalars(
        select(RawTxn).where(
            RawTxn.entity_id == entity.id,
            RawTxn.pending.is_(False),
            RawTxn.status.in_(_OPEN_STATUSES),
        )
    )
    count = 0
    for txn in rows:
        categorize_txn(session, txn, settings)
        count += 1
    session.flush()
    return count


def _pnl_names(session: Session, entity: Entity) -> set[str]:
    names = set(
        session.scalars(
            select(Account.name).where(
                Account.entity_id == entity.id,
                Account.report_section.in_(_PNL_SECTIONS),
            )
        )
    )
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


def import_sn_detail(
    session: Session,
    entity: Entity,
    text: str,
    month: str,
    *,
    learn_history: bool = False,
) -> dict:
    names = _pnl_names(session, entity)
    parsed = parse_detail(text, names)
    for path, amount in parsed["totals"].items():
        path = _clean_account_path(path, names)
        if not path:
            continue
        row = session.scalar(
            select(SnLine).where(
                SnLine.entity_id == entity.id,
                SnLine.period_month == month,
                SnLine.report == "pnl_detail",
                SnLine.account_path == path,
            )
        )
        if row is None:
            row = SnLine(
                entity_id=entity.id,
                period_month=month,
                report="pnl_detail",
                account_path=path,
                amount_cents=amount,
            )
            session.add(row)
        else:
            row.amount_cents = amount
    learned = 0
    if learn_history:
        postable = list(
            session.scalars(
                select(Account).where(Account.entity_id == entity.id, Account.postable.is_(True))
            )
        )
        by_path = {account.path: account for account in postable}
        counts: dict[tuple[str, int], int] = {}
        for txn in parsed["transactions"]:
            account = resolve_account(by_path, postable, txn["path"])
            if account is None or account.code in ASK_CODES or account.report_section == "equity":
                continue
            key = payee_from_memo(txn["memo"])
            if not key or "JOURNAL" in key:
                continue
            if key in names or _PAGE_MARKER.match(key):
                continue
            counts[(key, account.id)] = counts.get((key, account.id), 0) + 1
        for (key, account_id), hits in counts.items():
            row = session.scalar(
                select(Rule).where(
                    Rule.entity_id == entity.id,
                    Rule.source == "history",
                    Rule.merchant_key == key,
                )
            )
            if row is None:
                row = Rule(
                    entity_id=entity.id,
                    source="history",
                    merchant_key=key,
                    pattern=re.escape(key),
                    priority=60,
                    auto_post=True,
                    active=True,
                    note="Learned from a P&L detail export",
                )
                session.add(row)
            row.account_id = account_id
            row.hits = hits
            learned += 1
    session.flush()
    return {
        "totals": len(parsed["totals"]),
        "transactions": len(parsed["transactions"]),
        "history_rules": learned,
    }


def import_sn_reports(
    session: Session,
    entity: Entity,
    reports: list[dict],
    *,
    learn_history: bool = False,
    recategorize: bool = False,
    settings: Settings | None = None,
) -> dict:
    totals = 0
    transactions = 0
    history_rules = 0
    months: list[str] = []
    for report in reports:
        month = str(report.get("month") or "").strip()
        text = str(report.get("text") or "")
        if not month:
            raise ValueError("month is required")
        if not text.strip():
            raise ValueError("text is required")
        result = import_sn_detail(
            session, entity, text, month, learn_history=learn_history
        )
        totals += result["totals"]
        transactions += result["transactions"]
        history_rules += result["history_rules"]
        months.append(month)
    recategorized = recategorize_open(session, entity, settings) if recategorize else 0
    return {
        "months": months,
        "totals": totals,
        "transactions": transactions,
        "history_rules": history_rules,
        "recategorized": recategorized,
    }
