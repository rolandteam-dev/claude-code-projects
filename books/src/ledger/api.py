"""HTTP API for the review UI. The browser never receives database credentials."""

from __future__ import annotations

import hmac
import os
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, joinedload

from ledger.balances import ledger_balance
from ledger.categorize.engine import decide
from ledger.config import load_settings
from ledger.db import get_session
from ledger.demo import load_demo
from ledger.errors import BooksError, ClosingImbalance, PeriodLocked
from ledger.ingest.closings_import import import_closings, parse_closings_csv
from ledger.ingest.finance import ingest_finance
from ledger.ingest.gusto import import_gusto
from ledger.ingest.plaid import PlaidClient, sync_all
from ledger.ingest.sn_detail import import_sn_reports
from ledger.models import Account, Closing, Period, RawTxn, Recon, SourceAccount, Suggestion
from ledger.periods import ensure_period, month_end, set_status
from ledger.posting.closings import closing_public, post_closing, preview, upsert_closing
from ledger.posting.journal import reverse_entry
from ledger.reconcile import load_target, run_reconcile
from ledger.reports.drive import upload_files
from ledger.reports.pnl import build_pnl, report_public
from ledger.reports.pnl_review import build_pnl_review
from ledger.reports.render import build_pdf, build_xlsx, write_reports
from ledger.roster import list_roster, roster_public, upsert_agent
from ledger.seed import get_entity


class DecideBody(BaseModel):
    account_code: str | None = None
    create_rule: bool = False
    bulk: bool = False
    ignore: bool = False


class ClosingBody(BaseModel):
    file_no: str
    property_address: str
    close_date: str
    side: str
    stream: str
    method: str = "journal"
    gross_cents: int
    fee_income_cents: int = 0
    lpt_fee_cents: int = 19500
    broker_commission_cents: int = 0
    agent_name: str = ""
    agent_payout_cents: int = 0
    referral_kind: str = "none"
    referral_cents: int = 0
    tc_fee_cents: int = 30000
    bonus_cents: int = 0
    net_cents: int
    funding_account_code: str = "bs.bank.8000"
    source_doc_url: str = ""
    raw_txn_id: int | None = None
    note: str = ""


class PeriodBody(BaseModel):
    status: str


class ReconBody(BaseModel):
    source_account_id: int
    statement_balance_cents: int


class ReconcileBody(BaseModel):
    month: str
    target: dict | None = None
    target_source: str | None = None
    use_sn: bool = False


class ReportText(BaseModel):
    text: str
    month: str


class TextBody(BaseModel):
    text: str = ""
    month: str | None = None
    learn_history: bool = False
    recategorize: bool = False
    reports: list[ReportText] | None = None


class ClosingsImportBody(BaseModel):
    closings: list[dict] | None = None
    csv: str | None = None
    post: bool = False


class GustoImportBody(BaseModel):
    text: str = ""
    csv: str | None = None
    rows: list[dict] | None = None
    payrolls: list[dict] | None = None
    runs: list[dict] | None = None
    payroll: dict | list[dict] | None = None


class ReverseBody(BaseModel):
    on: str | None = None


class RosterBody(BaseModel):
    name: str
    segment: str
    aliases: list[str] | str = []
    active: bool = True
    historical: bool = False
    note: str = ""


def _error(exc: Exception) -> HTTPException:
    status = 409 if isinstance(exc, PeriodLocked) else 400
    return HTTPException(status, detail=str(exc))


def require_token(request: Request) -> None:
    expected = os.environ.get("BOOKS_API_TOKEN", "").strip()
    if not expected:
        return
    header = request.headers.get("authorization", "")
    if header != f"Bearer {expected}":
        raise HTTPException(401, detail="unauthorized")


def require_finance_token(request: Request) -> None:
    expected = os.environ.get("BOOKS_API_TOKEN", "").strip()
    if not expected:
        raise HTTPException(403, detail="BOOKS_API_TOKEN is not configured")
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(401, detail="unauthorized")
    if len(token) != len(expected) or not hmac.compare_digest(token, expected):
        raise HTTPException(403, detail="forbidden")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if os.environ.get("DATABASE_URL"):
        from ledger.db import session_factory
        from ledger.migrate import init_database
        from ledger.seed import seed

        init_database()
        session = session_factory()()
        try:
            seed(session)
            session.commit()
        finally:
            session.close()
    yield


app = FastAPI(title="Roland Books", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        os.environ.get("APP_BASE_URL", "http://127.0.0.1:3210"),
        "http://127.0.0.1:3210",
        "http://localhost:3210",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "service": "books", "db": bool(os.environ.get("DATABASE_URL"))}


def _entity(session: Session):
    return get_entity(session)


def _txn_public(txn: RawTxn) -> dict:
    suggestion = None
    attached = getattr(txn, "suggestion_row", None)
    if attached is not None:
        account = attached.account
        suggestion = {
            "account_code": account.code if account else None,
            "account_path": account.path if account else None,
            "account_name": account.name if account else None,
            "confidence_bps": attached.confidence_bps,
            "rationale": attached.rationale,
            "source": attached.source,
            "kind": attached.kind,
            "parity_exception": attached.parity_exception,
            "decision": attached.decision,
        }
    when = txn.posted_on or txn.authorized_on
    return {
        "id": txn.id,
        "date": when.isoformat() if when else None,
        "merchant": txn.merchant or txn.name,
        "name": txn.name,
        "description": txn.description,
        "amount_cents": txn.amount_cents,
        "direction": "out" if txn.amount_cents > 0 else "in",
        "mask": txn.source_account.mask,
        "source_name": txn.source_account.name,
        "status": txn.status,
        "pending": txn.pending,
        "merchant_key": txn.merchant_key,
        "conflict_note": txn.conflict_note,
        "suggestion": suggestion,
    }


@app.get("/api/transactions")
def list_transactions(
    month: str | None = None,
    status: str | None = None,
    mask: str | None = None,
    q: str | None = None,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    when = func.coalesce(RawTxn.posted_on, RawTxn.authorized_on)
    stmt = (
        select(RawTxn)
        .join(SourceAccount, SourceAccount.id == RawTxn.source_account_id)
        .where(RawTxn.entity_id == entity.id)
        .options(joinedload(RawTxn.source_account))
        .order_by(when.desc(), RawTxn.id.desc())
    )
    if month:
        year, mon = month.split("-")
        start = date(int(year), int(mon), 1)
        stmt = stmt.where(when >= start, when <= month_end(month))
    if status:
        stmt = stmt.where(RawTxn.status == status)
    if mask:
        stmt = stmt.where(SourceAccount.mask == mask)
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(or_(RawTxn.merchant.ilike(like), RawTxn.name.ilike(like)))
    rows = list(session.scalars(stmt.limit(500)).unique())
    suggestions = {}
    if rows:
        for suggestion in session.scalars(
            select(Suggestion)
            .where(Suggestion.raw_txn_id.in_([row.id for row in rows]))
            .options(joinedload(Suggestion.account))
        ).unique():
            suggestions[suggestion.raw_txn_id] = suggestion
    payload = []
    for txn in rows:
        txn.suggestion_row = suggestions.get(txn.id)
        payload.append(_txn_public(txn))
    return {"transactions": payload}


@app.post("/api/transactions/{txn_id}/decide")
def decide_transaction(
    txn_id: int,
    body: DecideBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    txn = session.get(RawTxn, txn_id)
    if txn is None:
        raise HTTPException(404, detail="transaction not found")
    try:
        return decide(
            session,
            txn,
            account_code=body.account_code,
            create_rule=body.create_rule,
            bulk=body.bulk,
            ignore=body.ignore,
        )
    except BooksError as exc:
        raise _error(exc) from exc


@app.post("/api/journals/{entry_id}/reverse")
def reverse_journal(
    entry_id: int,
    body: ReverseBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    from ledger.models import JournalEntry

    entry = session.get(JournalEntry, entry_id)
    if entry is None:
        raise HTTPException(404, detail="journal not found")
    on = None
    if body.on:
        year, month, day = body.on.split("-")
        on = date(int(year), int(month), int(day))
    try:
        reversal = reverse_entry(session, entry, on=on)
    except BooksError as exc:
        raise _error(exc) from exc
    return {"reversal_id": reversal.id}


@app.get("/api/accounts")
def list_accounts(
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    rows = session.scalars(
        select(Account).where(Account.entity_id == entity.id).order_by(Account.sort)
    )
    return {
        "accounts": [
            {
                "code": row.code,
                "name": row.name,
                "path": row.path,
                "section": row.report_section,
                "type": row.type,
                "postable": row.postable,
                "active": row.active,
                "historical": row.historical,
            }
            for row in rows
        ]
    }


@app.get("/api/closings")
def list_closings(
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    rows = session.scalars(
        select(Closing).where(Closing.entity_id == entity.id).order_by(Closing.close_date, Closing.file_no)
    )
    return {"closings": [closing_public(row) for row in rows]}


@app.post("/api/closings/preview")
def preview_closing(
    body: ClosingBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    closing = Closing(entity_id=entity.id, status="draft", **body.model_dump())
    year, month, day = body.close_date.split("-")
    closing.close_date = date(int(year), int(month), int(day))
    return preview(session, closing)


@app.post("/api/closings")
def save_closing(
    body: ClosingBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    try:
        row = upsert_closing(session, entity.id, body.model_dump())
    except BooksError as exc:
        raise _error(exc) from exc
    return closing_public(row)


@app.post("/api/closings/{closing_id}/post")
def post_closing_route(
    closing_id: int,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    closing = session.get(Closing, closing_id)
    if closing is None:
        raise HTTPException(404, detail="closing not found")
    try:
        entry = post_closing(session, closing)
    except (BooksError, ClosingImbalance) as exc:
        raise _error(exc) from exc
    return {"journal_entry_id": entry.id, "closing": closing_public(closing)}


@app.get("/api/periods")
def list_periods(
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    periods = list(
        session.scalars(select(Period).where(Period.entity_id == entity.id).order_by(Period.month))
    )
    sources = list(
        session.scalars(
            select(SourceAccount).where(
                SourceAccount.entity_id == entity.id, SourceAccount.alias.is_(False)
            )
        )
    )
    recons = list(session.scalars(select(Recon).where(Recon.entity_id == entity.id)))
    return {
        "periods": [{"month": row.month, "status": row.status} for row in periods],
        "sources": [
            {"id": row.id, "mask": row.mask, "name": row.name, "institution": row.institution}
            for row in sources
        ],
        "recons": [
            {
                "period_id": row.period_id,
                "source_account_id": row.source_account_id,
                "statement_balance_cents": row.statement_balance_cents,
                "ledger_balance_cents": row.ledger_balance_cents,
                "diff_cents": row.diff_cents,
            }
            for row in recons
        ],
    }


@app.post("/api/periods/{month}")
def update_period(
    month: str,
    body: PeriodBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    try:
        row = set_status(session, entity.id, month, body.status)
    except BooksError as exc:
        raise _error(exc) from exc
    return {"month": row.month, "status": row.status}


@app.post("/api/periods/{month}/recon")
def save_recon(
    month: str,
    body: ReconBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    period = ensure_period(session, entity.id, month)
    if period.status == "closed":
        raise HTTPException(409, detail=f"{month} is closed")
    source = session.get(SourceAccount, body.source_account_id)
    if source is None or source.entity_id != entity.id:
        raise HTTPException(404, detail="source account not found")
    balance = ledger_balance(session, source.ledger_account, month_end(month))
    diff = body.statement_balance_cents - balance
    row = session.scalar(
        select(Recon).where(
            Recon.period_id == period.id, Recon.source_account_id == source.id
        )
    )
    if row is None:
        row = Recon(
            entity_id=entity.id,
            period_id=period.id,
            source_account_id=source.id,
            statement_balance_cents=body.statement_balance_cents,
            ledger_balance_cents=balance,
            diff_cents=diff,
        )
        session.add(row)
    else:
        row.statement_balance_cents = body.statement_balance_cents
        row.ledger_balance_cents = balance
        row.diff_cents = diff
    session.flush()
    return {
        "statement_balance_cents": row.statement_balance_cents,
        "ledger_balance_cents": row.ledger_balance_cents,
        "diff_cents": row.diff_cents,
    }


@app.get("/api/reports/pnl")
def get_pnl(
    month: str,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    return report_public(build_pnl(session, entity, month))


@app.get("/api/reports/pnl-review")
def get_pnl_review(
    period: str = "month",
    start_date: str | None = None,
    end_date: str | None = None,
    team_segment: str = "all",
    as_of: str | None = None,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    try:
        return build_pnl_review(
            session,
            entity,
            period=period,
            start_date=start_date,
            end_date=end_date,
            team_segment=team_segment,
            as_of=as_of,
        )
    except BooksError as exc:
        raise _error(exc) from exc


@app.get("/api/roster")
def get_roster(
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    return {"agents": [roster_public(row) for row in list_roster(session, entity.id)]}


@app.post("/api/roster")
def create_roster_agent(
    body: RosterBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    try:
        row = upsert_agent(session, entity.id, body.model_dump())
    except BooksError as exc:
        raise _error(exc) from exc
    return roster_public(row)


@app.post("/api/roster/{agent_id}")
def update_roster_agent(
    agent_id: int,
    body: RosterBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    try:
        row = upsert_agent(session, entity.id, body.model_dump(), agent_id=agent_id)
    except BooksError as exc:
        raise _error(exc) from exc
    return roster_public(row)


@app.post("/api/reports/pnl/export")
def export_pnl(
    month: str,
    format: str = "pdf",
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
):
    entity = _entity(session)
    report = build_pnl(session, entity, month)
    if format == "xlsx":
        content = build_xlsx(report)
        media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        filename = f"pnl-{month}.xlsx"
    elif format == "pdf":
        content = build_pdf(report)
        media = "application/pdf"
        filename = f"pnl-{month}.pdf"
    else:
        raise HTTPException(400, detail="format must be pdf or xlsx")
    return Response(
        content,
        media_type=media,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/reports/pnl/drive")
def drive_pnl(
    month: str,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    report = build_pnl(session, entity, month)
    settings = load_settings()
    directory = Path(os.environ.get("BOOKS_EXPORT_DIR", "/tmp/books-reports"))
    paths = write_reports(report, directory)
    result = upload_files(settings, [Path(paths["pdf"]), Path(paths["xlsx"])])
    result["local"] = paths
    return result


@app.post("/api/ingest/finance")
async def ingest_finance_route(
    request: Request,
    session: Session = Depends(get_session),
    _: None = Depends(require_finance_token),
) -> dict:
    entity = _entity(session)
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(400, detail="JSON body required") from exc
    try:
        return ingest_finance(session, entity, payload, load_settings())
    except BooksError as exc:
        raise _error(exc) from exc


@app.post("/api/ingest/plaid")
def ingest_plaid(
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    settings = load_settings()
    try:
        results = sync_all(session, entity, PlaidClient(settings), settings)
    except BooksError as exc:
        raise _error(exc) from exc
    return {"results": results}


@app.post("/api/ingest/gusto")
def ingest_gusto(
    body: GustoImportBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_finance_token),
) -> dict:
    entity = _entity(session)
    try:
        return import_gusto(
            session,
            entity,
            load_settings(),
            payload=body.model_dump(),
        )
    except (BooksError, ValueError) as exc:
        raise _error(exc) from exc


@app.post("/api/ingest/sn-detail")
def ingest_sn(
    body: TextBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_finance_token),
) -> dict:
    reports = [row.model_dump() for row in body.reports] if body.reports else []
    if not reports:
        if not body.month:
            raise HTTPException(400, detail="month is required")
        if not body.text.strip():
            raise HTTPException(400, detail="text is required")
        reports = [{"month": body.month, "text": body.text}]
    entity = _entity(session)
    try:
        return import_sn_reports(
            session,
            entity,
            reports,
            learn_history=body.learn_history,
            recategorize=body.recategorize,
            settings=load_settings(),
        )
    except (BooksError, ValueError) as exc:
        raise _error(exc) from exc


@app.post("/api/ingest/closings")
def ingest_closings(
    body: ClosingsImportBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_finance_token),
) -> dict:
    rows = list(body.closings or [])
    if body.csv:
        try:
            rows.extend(parse_closings_csv(body.csv))
        except BooksError as exc:
            raise _error(exc) from exc
    if not rows:
        raise HTTPException(400, detail="pass closings or csv")
    entity = _entity(session)
    try:
        return import_closings(session, entity, rows, post=body.post)
    except BooksError as exc:
        raise _error(exc) from exc


@app.post("/api/categorize/rerun")
def rerun_categorize(
    session: Session = Depends(get_session),
    _: None = Depends(require_finance_token),
) -> dict:
    from ledger.ingest.sn_detail import recategorize_open

    entity = _entity(session)
    return {"recategorized": recategorize_open(session, entity, load_settings())}


@app.post("/api/reconcile")
def reconcile_route(
    body: ReconcileBody,
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    entity = _entity(session)
    target = body.target
    if target is None and body.target_source:
        try:
            target = load_target(body.target_source)
        except (OSError, ValueError) as exc:
            raise HTTPException(400, detail=str(exc)) from exc
    if target is None and not body.use_sn:
        env_target = os.environ.get("BOOKS_PNL_TARGET", "").strip()
        if env_target:
            try:
                target = load_target(env_target)
            except (OSError, ValueError) as exc:
                raise HTTPException(400, detail=str(exc)) from exc
    if target is None and not body.use_sn:
        raise HTTPException(400, detail="pass a target or use_sn")
    rows, table = run_reconcile(session, entity, body.month, target, use_sn=body.use_sn)
    failed = sum(1 for row in rows if not row["within_tolerance"])
    return {"rows": rows, "failed": failed, "table": table}


@app.post("/api/dev/demo")
def demo(
    session: Session = Depends(get_session),
    _: None = Depends(require_token),
) -> dict:
    if os.environ.get("BOOKS_ALLOW_DEMO", "").strip() != "1":
        raise HTTPException(404, detail="not found")
    entity = _entity(session)
    return load_demo(session, entity)
