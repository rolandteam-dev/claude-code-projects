from pathlib import Path

# books/src/ledger/paths.py -> books/
ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "migrations"
CONFIG = ROOT / "config"
