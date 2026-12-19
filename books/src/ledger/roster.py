"""Core Team vs SOI-only agent roster. Names stay editable after the confirmed seed."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.errors import BooksError
from ledger.models import AgentRoster, Entity

SEGMENTS = frozenset({"core", "soi"})
ENTITY_CODE = "mike-s-roland-llc"

# Confirmed Follow Up Boss roster for mike-s-roland-llc. Unconfirmed names and
# ops/non-agent accounts are intentionally omitted so Mike can assign them later.
CONFIRMED_ROSTER: list[dict] = [
    {"name": "Mike Roland", "segment": "core"},
    {"name": "Martine Goldberg", "segment": "core"},
    {"name": "Kenny Chung", "segment": "core"},
    {"name": "Sylvia Landa", "segment": "core"},
    {"name": "Eric Graham", "segment": "core"},
    {"name": "Nik Sharapov", "segment": "core"},
    {"name": "Jason Shawver", "segment": "core"},
    {"name": "Misty Sumner", "segment": "core"},
    {"name": "Patty Cierley", "segment": "core"},
    {"name": "Quetza Adame", "segment": "core"},
    {"name": "Anthony Ma", "segment": "core"},
    {"name": "Shantele Marcum", "segment": "core"},
    {"name": "Tatiana Davies", "segment": "core"},
    {"name": "Kate Frihse", "segment": "soi"},
    {"name": "Nicole Miller", "segment": "soi"},
    {"name": "Liza Rivera", "segment": "soi"},
    {"name": "Angel Angelov", "segment": "soi"},
    {"name": "Lynda Hwang", "segment": "soi"},
    {"name": "Susette Hein", "segment": "soi"},
    {"name": "Karen Lakes", "segment": "soi"},
    {"name": "Tamika Rutledge", "segment": "soi"},
    {"name": "Tamyra Roberts", "segment": "soi"},
]

# Left unseeded until Mike confirms Core vs SOI.
UNCONFIRMED_AGENTS = ("Fred Ocon", "Tyler Malkou")

# Drop leftover rows from the first roster seed so production cleans up on boot.
SEED_REMOVALS = ("Jamie Zahorobsky", "Fred Ocon")

# Ops and non-agent accounts. Never seed these as Core or SOI.
NON_AGENT_NAMES = (
    "Robby Mendoza",
    "Kristi Tildahl",
    "Resty Valdeleon",
    "Karen Valdivia",
    "Adin Roland",
    "Bebe Monge",
)


def normalize_name(value: str) -> str:
    return " ".join((value or "").strip().lower().split())


def alias_list(raw: str) -> list[str]:
    return [part.strip() for part in (raw or "").split(",") if part.strip()]


def roster_public(row: AgentRoster) -> dict:
    return {
        "id": row.id,
        "name": row.name,
        "aliases": alias_list(row.aliases),
        "segment": row.segment,
        "active": row.active,
        "historical": row.historical,
        "note": row.note,
    }


def list_roster(session: Session, entity_id: int) -> list[AgentRoster]:
    return list(
        session.scalars(
            select(AgentRoster)
            .where(AgentRoster.entity_id == entity_id)
            .order_by(AgentRoster.segment, AgentRoster.name)
        )
    )


def roster_index(rows: list[AgentRoster]) -> dict[str, AgentRoster]:
    index: dict[str, AgentRoster] = {}
    for row in rows:
        index[normalize_name(row.name)] = row
        for alias in alias_list(row.aliases):
            index[normalize_name(alias)] = row
    return index


def match_agent(index: dict[str, AgentRoster], name: str) -> AgentRoster | None:
    key = normalize_name(name)
    if not key:
        return None
    return index.get(key)


def _clean_segment(segment: str) -> str:
    value = (segment or "").strip().lower()
    if value not in SEGMENTS:
        raise BooksError("segment must be core or soi")
    return value


def _clean_name(name: str) -> str:
    value = " ".join((name or "").strip().split())
    if not value:
        raise BooksError("agent name is required")
    return value


def upsert_agent(
    session: Session,
    entity_id: int,
    fields: dict,
    *,
    agent_id: int | None = None,
) -> AgentRoster:
    name = _clean_name(str(fields.get("name") or ""))
    segment = _clean_segment(str(fields.get("segment") or ""))
    aliases = fields.get("aliases") or []
    if isinstance(aliases, str):
        alias_text = ", ".join(alias_list(aliases))
    else:
        alias_text = ", ".join(str(item).strip() for item in aliases if str(item).strip())
    row = None
    if agent_id is not None:
        row = session.get(AgentRoster, agent_id)
        if row is None or row.entity_id != entity_id:
            raise BooksError("agent not found")
    if row is None:
        row = session.scalar(
            select(AgentRoster).where(
                AgentRoster.entity_id == entity_id, AgentRoster.name == name
            )
        )
    clash = session.scalar(
        select(AgentRoster).where(
            AgentRoster.entity_id == entity_id, AgentRoster.name == name
        )
    )
    if clash is not None and (row is None or clash.id != row.id):
        raise BooksError(f"{name} is already on the roster")
    if row is None:
        row = AgentRoster(entity_id=entity_id, name=name)
        session.add(row)
    row.name = name
    row.aliases = alias_text
    row.segment = segment
    if "active" in fields:
        row.active = bool(fields["active"])
    if "historical" in fields:
        row.historical = bool(fields["historical"])
    if "note" in fields:
        row.note = str(fields.get("note") or "")
    session.flush()
    return row


def seed_roster(session: Session, entity_id: int) -> None:
    """Insert confirmed agents that are missing. Never overwrite a UI edit."""
    entity = session.get(Entity, entity_id)
    rows = list(
        session.scalars(select(AgentRoster).where(AgentRoster.entity_id == entity_id))
    )
    if entity is not None and entity.code == ENTITY_CODE:
        removals = {normalize_name(name) for name in SEED_REMOVALS}
        kept: list[AgentRoster] = []
        for row in rows:
            if normalize_name(row.name) in removals:
                session.delete(row)
            else:
                kept.append(row)
        rows = kept
        session.flush()
    existing = {normalize_name(row.name): row for row in rows}
    blocked = {normalize_name(name) for name in UNCONFIRMED_AGENTS + NON_AGENT_NAMES}
    for spec in CONFIRMED_ROSTER:
        key = normalize_name(spec["name"])
        if key in blocked or key in existing:
            continue
        session.add(
            AgentRoster(
                entity_id=entity_id,
                name=spec["name"],
                aliases="",
                segment=spec["segment"],
                active=bool(spec.get("active", True)),
                historical=bool(spec.get("historical", False)),
                note=str(spec.get("note") or ""),
            )
        )
    session.flush()
