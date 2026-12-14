class BooksError(Exception):
    """Expected ledger failure the API can show to a reviewer."""


class PeriodLocked(BooksError):
    """A closed month rejects new journal lines."""


class UnbalancedEntry(BooksError):
    """A journal's debits and credits do not match."""


class ClosingImbalance(BooksError):
    """Gross commission does not tie to the net deposit."""
