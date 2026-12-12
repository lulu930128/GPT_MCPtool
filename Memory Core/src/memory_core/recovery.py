"""Offline recovery. Only restore into a freshly created directory."""

import hashlib
import json
import shutil
import sqlite3
from pathlib import Path

from memory_core.errors import OperationError


def check_content(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise OperationError("Broken foreign keys in backup")
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachment_blobs'"
    ).fetchone():
        return
    missing = db.execute("""
        SELECT 1 FROM attachments a LEFT JOIN attachment_blobs b ON b.digest=a.content_hash
        LEFT JOIN revisions r ON r.target_id=a.record_id AND r.revision_no=a.revision_no
        AND r.target_type='record'
        WHERE a.revision_no IS NULL OR b.digest IS NULL OR length(b.content) != a.size_bytes
        OR r.id IS NULL LIMIT 1
    """).fetchone()
    if missing:
        raise OperationError("Incomplete attachment or revision in backup")
    for digest, data in db.execute("SELECT digest, content FROM attachment_blobs"):
        if hashlib.sha256(data).hexdigest() != digest:
            raise OperationError("Attachment digest mismatch")


def restore_copy(backup: Path, directory: Path) -> Path:
    from memory_core.operations import _sha256_file, verify_sqlite_backup

    manifest = json.loads(backup.with_suffix(".manifest.json").read_text("utf8"))
    if (
        manifest.get("format") != "memory-core-sqlite-backup"
        or manifest.get("database_file") != backup.name
        or manifest.get("sha256") != _sha256_file(backup)
    ):
        raise OperationError("Backup manifest mismatch")
    directory.mkdir(exist_ok=False)
    pending = directory / "copy.pending"
    target = directory / "memory_core.db"
    with backup.open("rb") as src, pending.open("xb") as dest:
        shutil.copyfileobj(src, dest)
    if (
        _sha256_file(pending) != manifest["sha256"]
        or verify_sqlite_backup(pending) != manifest["verification"]
    ):
        raise OperationError("Restored copy failed verification")
    pending.rename(target)
    return target
