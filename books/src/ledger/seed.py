"""Idempotent seed: one entity, the chart, the in-scope feeds, and vendor rules."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.rules_data import SEED_RULES
from ledger.coa import CHART, CoaNode
from ledger.models import Account, Entity, Rule, SourceAccount
from ledger.roster import seed_roster

ENTITY_CODE = "mike-s-roland-llc"
LEGAL_NAME = "Mike S Roland LLC"
DBA = "The Roland Team"

SOURCES = [
    {
        "institution": "Wells Fargo",
        "mask": "8000",
        "code": "bs.bank.8000",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Business Checking (8000)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "5283",
        "code": "bs.bank.5283",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Charity (5283)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "2174",
        "code": "bs.bank.2174",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Company Card (2174)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "6641",
        "code": "bs.bank.6641",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Payroll (6641)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "1465",
        "code": "bs.bank.1465",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Initiate Business Checking (1465)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "3105",
        "code": "bs.bank.3105",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Initiate Business Checking (3105)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "3091",
        "code": "bs.bank.3091",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Initiate Business Checking (3091)",
    },
    {
        "institution": "Wells Fargo",
        "mask": "5166",
        "code": "bs.cc.wf.5166",
        "token_env": "PLAID_ACCESS_TOKEN_WELLS_FARGO",
        "alias": False,
        "name": "WF Signify Business Essential Card (5166)",
    },
    {
        "institution": "American Express",
        "mask": "3007",
        "code": "bs.cc.amex",
        "token_env": "PLAID_ACCESS_TOKEN_AMEX",
        "alias": False,
        "name": "AMEX Business Platinum CC",
    },
    {
        "institution": "American Express",
        "mask": "2009",
        "code": "bs.cc.amex",
        "token_env": "PLAID_ACCESS_TOKEN_AMEX",
        "alias": True,
        "name": "AMEX Business Platinum CC (suffix 2009)",
    },
]


def get_entity(session: Session) -> Entity:
    entity = session.scalar(select(Entity).where(Entity.code == ENTITY_CODE))
    if entity is None:
        entity = Entity(code=ENTITY_CODE, legal_name=LEGAL_NAME, dba=DBA, currency="USD")
        session.add(entity)
        session.flush()
    else:
        entity.legal_name = LEGAL_NAME
        entity.dba = DBA
    return entity


def account_by_code(session: Session, entity_id: int, code: str) -> Account:
    account = session.scalar(
        select(Account).where(Account.entity_id == entity_id, Account.code == code)
    )
    if account is None:
        raise KeyError(code)
    return account


def _upsert_node(
    session: Session,
    entity_id: int,
    node: CoaNode,
    parent: Account | None,
    path: str,
    sort: list[int],
) -> None:
    sort[0] += 1
    row = session.scalar(
        select(Account).where(Account.entity_id == entity_id, Account.code == node.code)
    )
    if row is None:
        row = Account(entity_id=entity_id, code=node.code)
        session.add(row)
    row.parent_id = parent.id if parent else None
    row.name = node.name
    row.path = path
    row.type = node.type
    row.report_section = node.section
    row.normal = node.normal
    row.sort = sort[0]
    row.active = node.active
    row.postable = node.postable
    row.historical = node.historical
    session.flush()
    for child in node.children:
        child_path = f"{path}:{child.name}"
        _upsert_node(session, entity_id, child, row, child_path, sort)


def seed_chart(session: Session, entity_id: int) -> None:
    sort = [0]
    for node in CHART:
        _upsert_node(session, entity_id, node, None, node.name, sort)


def seed_sources(session: Session, entity_id: int) -> None:
    for spec in SOURCES:
        row = session.scalar(
            select(SourceAccount).where(
                SourceAccount.entity_id == entity_id,
                SourceAccount.institution == spec["institution"],
                SourceAccount.mask == spec["mask"],
            )
        )
        ledger = account_by_code(session, entity_id, spec["code"])
        if row is None:
            row = SourceAccount(
                entity_id=entity_id,
                institution=spec["institution"],
                mask=spec["mask"],
            )
            session.add(row)
        row.ledger_account_id = ledger.id
        row.token_env = spec["token_env"]
        row.alias = spec["alias"]
        row.in_scope = True
        row.name = spec["name"]
    session.flush()


_OBSOLETE_RULE_PATTERNS = ("ZILLOW AGENT SOLUTIONS", "T MOBILE|TMOBILE|\\bVERIZON\\b")


def seed_rules(session: Session, entity_id: int) -> None:
    for pattern in _OBSOLETE_RULE_PATTERNS:
        stale = session.scalars(
            select(Rule).where(
                Rule.entity_id == entity_id,
                Rule.source == "rule",
                Rule.pattern == pattern,
            )
        )
        for row in stale:
            row.active = False
    for spec in SEED_RULES:
        row = session.scalar(
            select(Rule).where(
                Rule.entity_id == entity_id,
                Rule.source == "rule",
                Rule.pattern == spec["pattern"],
                Rule.merchant_key.is_(None),
            )
        )
        account = None
        if spec["account"]:
            account = account_by_code(session, entity_id, spec["account"])
        if row is None:
            row = Rule(entity_id=entity_id, source="rule", pattern=spec["pattern"])
            session.add(row)
        row.priority = spec["priority"]
        row.account_id = account.id if account else None
        row.auto_post = bool(spec["auto_post"])
        row.parity_exception = bool(spec["parity_exception"])
        row.active = True
        row.note = spec["note"]
        row.merchant_key = None
    session.flush()


def seed(session: Session) -> Entity:
    entity = get_entity(session)
    seed_chart(session, entity.id)
    seed_sources(session, entity.id)
    seed_rules(session, entity.id)
    seed_roster(session, entity.id)
    return entity
