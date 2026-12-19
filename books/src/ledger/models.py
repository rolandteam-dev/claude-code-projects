"""Ledger tables. Every row carries entity_id so a second company can be added later."""

from __future__ import annotations

from datetime import date, datetime, timezone

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class Entity(Base):
    __tablename__ = "entity"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    code: Mapped[str] = mapped_column(String(64), unique=True)
    legal_name: Mapped[str] = mapped_column(String(200))
    dba: Mapped[str] = mapped_column(String(200))
    currency: Mapped[str] = mapped_column(String(3), default="USD")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Account(Base):
    __tablename__ = "account"
    __table_args__ = (
        UniqueConstraint("entity_id", "code", name="uq_account_code"),
        UniqueConstraint("entity_id", "path", name="uq_account_path"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("account.id"), nullable=True)
    code: Mapped[str] = mapped_column(String(80))
    name: Mapped[str] = mapped_column(String(200))
    path: Mapped[str] = mapped_column(String(500))
    type: Mapped[str] = mapped_column(String(32))
    report_section: Mapped[str] = mapped_column(String(32))
    normal: Mapped[str] = mapped_column(String(8))  # debit or credit
    sort: Mapped[int] = mapped_column(Integer, default=0)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    postable: Mapped[bool] = mapped_column(Boolean, default=True)
    historical: Mapped[bool] = mapped_column(Boolean, default=False)

    parent: Mapped[Account | None] = relationship(remote_side="Account.id")


class SourceAccount(Base):
    __tablename__ = "source_account"
    __table_args__ = (
        UniqueConstraint("entity_id", "institution", "mask", name="uq_source_mask"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    ledger_account_id: Mapped[int] = mapped_column(ForeignKey("account.id"))
    institution: Mapped[str] = mapped_column(String(80))
    mask: Mapped[str] = mapped_column(String(4))
    plaid_account_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    token_env: Mapped[str] = mapped_column(String(80))
    in_scope: Mapped[bool] = mapped_column(Boolean, default=True)
    alias: Mapped[bool] = mapped_column(Boolean, default=False)
    name: Mapped[str] = mapped_column(String(200))

    ledger_account: Mapped[Account] = relationship()


class PlaidCursor(Base):
    __tablename__ = "plaid_cursor"
    __table_args__ = (UniqueConstraint("entity_id", "token_env", name="uq_plaid_cursor"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    token_env: Mapped[str] = mapped_column(String(80))
    cursor: Mapped[str] = mapped_column(Text, default="")


class Period(Base):
    __tablename__ = "period"
    __table_args__ = (UniqueConstraint("entity_id", "month", name="uq_period"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    month: Mapped[str] = mapped_column(String(7))  # YYYY-MM
    status: Mapped[str] = mapped_column(String(16), default="open")  # open, in_review, closed


class JournalEntry(Base):
    __tablename__ = "journal_entry"
    __table_args__ = (
        UniqueConstraint("entity_id", "source", "external_id", name="uq_entry_external"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    entry_date: Mapped[date] = mapped_column(Date)
    memo: Mapped[str] = mapped_column(Text, default="")
    num: Mapped[str] = mapped_column(String(64), default="")
    source: Mapped[str] = mapped_column(String(32))
    period_month: Mapped[str] = mapped_column(String(7), index=True)
    reversed_by_id: Mapped[int | None] = mapped_column(
        ForeignKey("journal_entry.id"), nullable=True
    )
    external_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    lines: Mapped[list[JournalLine]] = relationship(
        back_populates="entry", cascade="all, delete-orphan"
    )


class JournalLine(Base):
    __tablename__ = "journal_line"
    __table_args__ = (
        CheckConstraint(
            "(debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0)",
            name="ck_line_one_side",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    entry_id: Mapped[int] = mapped_column(ForeignKey("journal_entry.id"), index=True)
    account_id: Mapped[int] = mapped_column(ForeignKey("account.id"), index=True)
    debit_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    credit_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    payee: Mapped[str] = mapped_column(String(200), default="")
    memo: Mapped[str] = mapped_column(Text, default="")

    entry: Mapped[JournalEntry] = relationship(back_populates="lines")
    account: Mapped[Account] = relationship()


class RawTxn(Base):
    __tablename__ = "raw_txn"
    __table_args__ = (UniqueConstraint("entity_id", "plaid_txn_id", name="uq_plaid_txn"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    source_account_id: Mapped[int] = mapped_column(ForeignKey("source_account.id"), index=True)
    plaid_txn_id: Mapped[str] = mapped_column(String(120))
    pending_plaid_id: Mapped[str | None] = mapped_column(String(120), nullable=True)
    posted_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    authorized_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    amount_cents: Mapped[int] = mapped_column(BigInteger)  # Plaid sign: positive leaves the account
    name: Mapped[str] = mapped_column(String(300), default="")
    merchant: Mapped[str] = mapped_column(String(300), default="")
    description: Mapped[str] = mapped_column(Text, default="")
    pending: Mapped[bool] = mapped_column(Boolean, default=False)
    status: Mapped[str] = mapped_column(String(32), default="unreviewed", index=True)
    journal_entry_id: Mapped[int | None] = mapped_column(
        ForeignKey("journal_entry.id"), nullable=True
    )
    merchant_key: Mapped[str] = mapped_column(String(300), default="", index=True)
    conflict_note: Mapped[str] = mapped_column(Text, default="")

    source_account: Mapped[SourceAccount] = relationship()


class Rule(Base):
    __tablename__ = "rule"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    priority: Mapped[int] = mapped_column(Integer, default=100)
    pattern: Mapped[str] = mapped_column(Text, default="")
    account_id: Mapped[int | None] = mapped_column(ForeignKey("account.id"), nullable=True)
    source: Mapped[str] = mapped_column(String(16))  # rule, history, ai
    hits: Mapped[int] = mapped_column(Integer, default=0)
    auto_post: Mapped[bool] = mapped_column(Boolean, default=False)
    parity_exception: Mapped[bool] = mapped_column(Boolean, default=False)
    merchant_key: Mapped[str | None] = mapped_column(String(300), nullable=True, index=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    note: Mapped[str] = mapped_column(Text, default="")

    account: Mapped[Account | None] = relationship()


class Suggestion(Base):
    __tablename__ = "suggestion"
    __table_args__ = (UniqueConstraint("raw_txn_id", name="uq_suggestion_txn"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    raw_txn_id: Mapped[int] = mapped_column(ForeignKey("raw_txn.id"), index=True)
    account_id: Mapped[int | None] = mapped_column(ForeignKey("account.id"), nullable=True)
    confidence_bps: Mapped[int] = mapped_column(Integer, default=0)
    rationale: Mapped[str] = mapped_column(Text, default="")
    decision: Mapped[str] = mapped_column(String(16), default="pending")
    source: Mapped[str] = mapped_column(String(16), default="rule")
    kind: Mapped[str] = mapped_column(String(32), default="expense")
    auto_posted: Mapped[bool] = mapped_column(Boolean, default=False)
    parity_exception: Mapped[bool] = mapped_column(Boolean, default=False)

    account: Mapped[Account | None] = relationship()


class Closing(Base):
    __tablename__ = "closing"
    __table_args__ = (UniqueConstraint("entity_id", "file_no", name="uq_closing_file"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    file_no: Mapped[str] = mapped_column(String(32))
    property_address: Mapped[str] = mapped_column(String(300))
    close_date: Mapped[date] = mapped_column(Date)
    side: Mapped[str] = mapped_column(String(16))  # buyer, listing, lease, referral
    stream: Mapped[str] = mapped_column(String(16))  # team, soi, owner
    method: Mapped[str] = mapped_column(String(16), default="journal")  # journal, split_deposit
    gross_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    fee_income_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    lpt_fee_cents: Mapped[int] = mapped_column(BigInteger, default=19500)
    broker_commission_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    agent_name: Mapped[str] = mapped_column(String(200), default="")
    agent_payout_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    referral_kind: Mapped[str] = mapped_column(String(16), default="none")  # zillow, other, none
    referral_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    tc_fee_cents: Mapped[int] = mapped_column(BigInteger, default=30000)
    bonus_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    net_cents: Mapped[int] = mapped_column(BigInteger, default=0)
    funding_account_code: Mapped[str] = mapped_column(String(80), default="bs.bank.8000")
    source_doc_url: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(16), default="draft")
    raw_txn_id: Mapped[int | None] = mapped_column(ForeignKey("raw_txn.id"), nullable=True)
    journal_entry_id: Mapped[int | None] = mapped_column(
        ForeignKey("journal_entry.id"), nullable=True
    )
    note: Mapped[str] = mapped_column(Text, default="")


class Recon(Base):
    __tablename__ = "recon"
    __table_args__ = (
        UniqueConstraint("period_id", "source_account_id", name="uq_recon"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    period_id: Mapped[int] = mapped_column(ForeignKey("period.id"), index=True)
    source_account_id: Mapped[int] = mapped_column(ForeignKey("source_account.id"))
    statement_balance_cents: Mapped[int] = mapped_column(BigInteger)
    ledger_balance_cents: Mapped[int] = mapped_column(BigInteger)
    diff_cents: Mapped[int] = mapped_column(BigInteger)


class SnLine(Base):
    __tablename__ = "sn_line"
    __table_args__ = (
        UniqueConstraint(
            "entity_id", "period_month", "report", "account_path", name="uq_sn_line"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    period_month: Mapped[str] = mapped_column(String(7))
    report: Mapped[str] = mapped_column(String(32))
    account_path: Mapped[str] = mapped_column(String(500))
    amount_cents: Mapped[int] = mapped_column(BigInteger)


class Variance(Base):
    __tablename__ = "variance"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    period_month: Mapped[str] = mapped_column(String(7), index=True)
    account_path: Mapped[str] = mapped_column(String(500))
    books_cents: Mapped[int] = mapped_column(BigInteger)
    target_cents: Mapped[int] = mapped_column(BigInteger)
    diff_cents: Mapped[int] = mapped_column(BigInteger)
    within_tolerance: Mapped[bool] = mapped_column(Boolean, default=False)


class AgentRoster(Base):
    __tablename__ = "agent_roster"
    __table_args__ = (
        UniqueConstraint("entity_id", "name", name="uq_agent_roster_name"),
        CheckConstraint("segment IN ('core', 'soi')", name="ck_agent_roster_segment"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entity.id"), index=True)
    name: Mapped[str] = mapped_column(String(200))
    aliases: Mapped[str] = mapped_column(Text, default="")
    segment: Mapped[str] = mapped_column(String(16))  # core or soi
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    historical: Mapped[bool] = mapped_column(Boolean, default=False)
    note: Mapped[str] = mapped_column(Text, default="")
