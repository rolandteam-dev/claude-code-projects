"""Command line for migrate, ingest, reports, and the acceptance reconciliation."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from sqlalchemy.orm import Session

from ledger.config import load_settings
from ledger.db import session_factory
from ledger.demo import load_demo
from ledger.ingest.gusto import import_gusto
from ledger.ingest.plaid import PlaidClient, sync_all
from ledger.ingest.sn_detail import import_sn_detail
from ledger.migrate import init_database
from ledger.posting.closings import post_closing, upsert_closing
from ledger.posting.opening import load_opening_file
from ledger.reconcile import load_target, run_reconcile
from ledger.reports.drive import upload_files
from ledger.reports.pnl import build_pnl
from ledger.reports.render import write_reports
from ledger.seed import seed


def _ready() -> Session:
    if not os.environ.get("DATABASE_URL"):
        raise SystemExit("DATABASE_URL is not set")
    init_database()
    session = session_factory()()
    seed(session)
    session.commit()
    return session


def _finish(session: Session) -> int:
    session.commit()
    session.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="books")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("migrate")
    sub.add_parser("seed")
    sub.add_parser("serve")
    sub.add_parser("sync-plaid")
    exchange = sub.add_parser("plaid-exchange")
    exchange.add_argument("public_token")
    sub.add_parser("demo")

    gusto = sub.add_parser("import-gusto")
    gusto.add_argument("file")

    detail = sub.add_parser("import-sn-detail")
    detail.add_argument("file")
    detail.add_argument("--month", required=True)
    detail.add_argument("--history", action="store_true")
    detail.add_argument("--recategorize", action="store_true")

    closings = sub.add_parser("import-closings")
    closings.add_argument("file")
    closings.add_argument("--post", action="store_true")

    opening = sub.add_parser("import-opening")
    opening.add_argument("file")

    report = sub.add_parser("report")
    report.add_argument("--month", required=True)
    report.add_argument("--out", required=True)
    report.add_argument("--drive", action="store_true")

    reconcile = sub.add_parser("reconcile")
    reconcile.add_argument("--month", required=True)
    reconcile.add_argument("--target")
    reconcile.add_argument("--sn", action="store_true")

    args = parser.parse_args(argv)
    if args.cmd == "serve":
        import uvicorn

        port = int(os.environ.get("PORT", "8000"))
        uvicorn.run("ledger.api:app", host="0.0.0.0", port=port)
        return 0
    if args.cmd == "plaid-exchange":
        settings = load_settings()
        result = PlaidClient(settings).exchange_public_token(args.public_token)
        print(json.dumps({"item_id": result.get("item_id"), "access_token": result.get("access_token")}))
        return 0

    session = _ready()
    try:
        if args.cmd in {"migrate", "seed"}:
            print("ready")
            return _finish(session)
        if args.cmd == "demo":
            if os.environ.get("BOOKS_ALLOW_DEMO", "").strip() != "1":
                raise SystemExit("Refusing demo data unless BOOKS_ALLOW_DEMO=1")
            from ledger.seed import get_entity

            print(json.dumps(load_demo(session, get_entity(session))))
            return _finish(session)
        if args.cmd == "sync-plaid":
            settings = load_settings()
            from ledger.seed import get_entity

            result = sync_all(session, get_entity(session), PlaidClient(settings), settings)
            print(json.dumps(result))
            return _finish(session)
        if args.cmd == "import-gusto":
            from ledger.seed import get_entity

            text = Path(args.file).read_text()
            print(
                json.dumps(
                    import_gusto(
                        session,
                        get_entity(session),
                        load_settings(),
                        text=text,
                    )
                )
            )
            return _finish(session)
        if args.cmd == "import-sn-detail":
            from ledger.seed import get_entity

            text = Path(args.file).read_text()
            from ledger.ingest.sn_detail import recategorize_open

            result = import_sn_detail(
                session,
                get_entity(session),
                text,
                args.month,
                learn_history=args.history,
            )
            if args.recategorize:
                result["recategorized"] = recategorize_open(
                    session, get_entity(session), load_settings()
                )
            print(json.dumps(result))
            return _finish(session)
        if args.cmd == "import-closings":
            from ledger.seed import get_entity

            entity = get_entity(session)
            payload = json.loads(Path(args.file).read_text())
            ids = []
            for row in payload["closings"]:
                from ledger.money import parse_dollars

                fields = dict(row)
                for key in (
                    "gross",
                    "fee_income",
                    "lpt_fee",
                    "broker_commission",
                    "agent_payout",
                    "referral",
                    "tc_fee",
                    "bonus",
                    "net",
                ):
                    if key in fields:
                        fields[f"{key}_cents"] = parse_dollars(fields.pop(key))
                closing = upsert_closing(session, entity.id, fields)
                if args.post:
                    post_closing(session, closing)
                ids.append(closing.file_no)
            print(json.dumps({"closings": ids, "posted": bool(args.post)}))
            return _finish(session)
        if args.cmd == "import-opening":
            from ledger.seed import get_entity

            print(json.dumps(load_opening_file(session, get_entity(session), Path(args.file))))
            return _finish(session)
        if args.cmd == "report":
            from ledger.seed import get_entity

            entity = get_entity(session)
            report = build_pnl(session, entity, args.month)
            paths = write_reports(report, Path(args.out))
            result = {"files": paths}
            if args.drive:
                result["drive"] = upload_files(
                    load_settings(), [Path(paths["pdf"]), Path(paths["xlsx"])]
                )
            print(json.dumps(result))
            return _finish(session)
        if args.cmd == "reconcile":
            from ledger.seed import get_entity

            source = args.target or os.environ.get("BOOKS_PNL_TARGET") or ""
            target = load_target(source) if source else None
            if target is None and not args.sn:
                raise SystemExit("pass --target, set BOOKS_PNL_TARGET, or pass --sn")
            rows, table = run_reconcile(
                session, get_entity(session), args.month, target, use_sn=args.sn
            )
            print(table)
            _finish(session)
            return 1 if any(not row["within_tolerance"] for row in rows) else 0
    except Exception:
        session.rollback()
        session.close()
        raise
    return 0


if __name__ == "__main__":
    sys.exit(main())
