"""Apply numbered SQL files on Postgres. SQLite (local demos and tests) uses the models."""

from __future__ import annotations

from sqlalchemy import text
from sqlalchemy.engine import Engine

from ledger.db import create_schema, get_engine
from ledger.paths import MIGRATIONS


def _split_sql(script: str) -> list[str]:
    parts: list[str] = []
    buffer: list[str] = []
    for line in script.splitlines():
        stripped = line.strip()
        if stripped.startswith("--"):
            continue
        buffer.append(line)
        if stripped.endswith(";"):
            statement = "\n".join(buffer).strip().rstrip(";").strip()
            buffer = []
            if statement:
                parts.append(statement)
    tail = "\n".join(buffer).strip().rstrip(";").strip()
    if tail:
        parts.append(tail)
    return parts


def apply_sql_migrations(engine: Engine) -> list[str]:
    applied: list[str] = []
    files = sorted(MIGRATIONS.glob("*.sql"))
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version TEXT PRIMARY KEY,
                    applied_at TIMESTAMPTZ DEFAULT NOW()
                )
                """
            )
        )
        rows = conn.execute(text("SELECT version FROM schema_migrations")).fetchall()
        done = {row[0] for row in rows}
        for path in files:
            version = path.stem
            if version in done:
                continue
            for statement in _split_sql(path.read_text()):
                conn.execute(text(statement))
            conn.execute(
                text("INSERT INTO schema_migrations (version) VALUES (:version)"),
                {"version": version},
            )
            applied.append(version)
    return applied


def init_database(engine: Engine | None = None) -> None:
    engine = engine or get_engine()
    if engine.dialect.name == "postgresql":
        apply_sql_migrations(engine)
    else:
        create_schema(engine)
