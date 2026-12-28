"""A shared, opt-in ceiling on Claude SDK calls. No credits on crash or retry."""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path


def reserve(ledger: str, limit: int, stage: str) -> bool:
    path = Path(ledger).expanduser()
    if not path.is_absolute() or path.is_symlink():
        raise ValueError("dispatch_ledger must be an absolute, non-symlink path")
    fd = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    os.close(fd)
    db = sqlite3.connect(path, timeout=5)
    try:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS dispatch (stage TEXT, ceiling INTEGER, started TEXT)")
        used, previous = db.execute("SELECT count(*), min(ceiling) FROM dispatch").fetchone()
        # A second project cannot raise an already reserved limit.
        if used >= min(limit, previous or limit):
            return False
        db.execute("INSERT INTO dispatch VALUES (?, ?, datetime('now'))", (stage, limit))
        db.commit()
        return True
    finally:
        db.close()
