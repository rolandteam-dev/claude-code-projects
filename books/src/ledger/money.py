"""Integer cents. Display and parsing never use binary floats."""

from __future__ import annotations

from decimal import Decimal, InvalidOperation

from ledger.errors import BooksError


def parse_dollars(value: object) -> int:
    """Parse a dollar amount into cents.

    Accepts '1,234.56', '$1,234.56', '(1.00)' for negatives, or a Decimal.
    Rejects more than two decimal places.
    """
    if isinstance(value, bool) or value is None:
        raise BooksError("amount is missing")
    if isinstance(value, int):
        raise BooksError("pass dollars as a string so cents are not ambiguous")
    if isinstance(value, float):
        raise BooksError("float amounts are not accepted")
    text = str(value).strip().replace("$", "").replace(",", "").replace(" ", "")
    if not text:
        raise BooksError("amount is empty")
    negative = False
    if text.startswith("(") and text.endswith(")"):
        negative = True
        text = text[1:-1]
    try:
        amount = Decimal(text)
    except InvalidOperation as exc:
        raise BooksError(f"not a dollar amount: {value}") from exc
    if amount.as_tuple().exponent < -2:
        raise BooksError("amounts are limited to cents")
    cents = int((amount * 100).to_integral_value())
    return -cents if negative else cents


def format_cents(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    whole, frac = divmod(abs(int(cents)), 100)
    return f"{sign}{whole:,}.{frac:02d}"
