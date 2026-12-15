import pytest
from sqlalchemy.orm import sessionmaker

from ledger.db import create_schema, make_engine
from ledger.seed import seed


@pytest.fixture(autouse=True)
def isolated_env(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("BOOKS_API_TOKEN", raising=False)
    monkeypatch.delenv("AI_API_KEY", raising=False)
    monkeypatch.delenv("BOOKS_ALLOW_DEMO", raising=False)


@pytest.fixture
def session(tmp_path):
    # A file database is shared across the TestClient worker thread.
    # sqlite:// memory databases are not.
    engine = make_engine(f"sqlite:///{tmp_path}/books.sqlite")
    create_schema(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False, future=True)
    db = factory()
    seed(db)
    db.commit()
    yield db
    db.close()
