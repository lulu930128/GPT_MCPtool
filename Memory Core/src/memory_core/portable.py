"""Offline reader for explicitly exported JSON. Never renders record markup as HTML."""

import html
import json
from pathlib import Path

from memory_core.errors import OperationError


def render_export(source: Path, destination: Path) -> int:
    document = json.loads(source.read_text(encoding="utf-8-sig"))
    if document.get("format") != "memory-core-export" or document.get("schema_version") != 1:
        raise OperationError("Unsupported export")
    rows = document["tables"]["records"]
    records = [r for r in rows if not r["deleted_at"] and r["lifecycle_status"] == "active"]
    records.sort(key=lambda r: (r["occurred_start"] or "", r["id"]), reverse=True)
    destination.mkdir(exist_ok=False)
    note = (
        f"有效紀錄 {len(records)} 筆，已封存或被取代 {len(rows) - len(records)} 筆未列入。"
        "附件內容請由完整備份還原。"
    )
    with (
        (destination / "history.html").open("x", encoding="utf8") as page,
        (destination / "history.md").open("x", encoding="utf8") as md,
    ):
        page.write("""<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>我的回顧</title><style>body{max-width:50rem;margin:3em auto;padding:1em;
font:1rem/1.7 system-ui;color:#14213d;overflow-wrap:anywhere}article{border-top:1px solid #d9e0e7;
padding:1.2em 0}time{color:#0f766e}pre{white-space:pre-wrap}</style><h1>我的回顧</h1>""")
        page.write("<p>" + note + "</p>")
        md.write("# 我的回顧\n\n" + note + "\n")
        for r in records:
            when = f"{r['occurred_start'] or '日期未知'} · {r['date_precision']}"
            content = json.dumps(r, ensure_ascii=False, indent=2)
            page.write(
                f"<article><time>{html.escape(when)}</time><h2>{html.escape(r['title'])}</h2>"
                f"<pre>{html.escape(content)}</pre></article>"
            )
            # Indented JSON keeps arbitrary Markdown, links and HTML inert.
            md.write("\n## " + html.escape(when) + "\n\n")
            md.writelines("    " + line + "\n" for line in content.splitlines())
        page.write("</html>")
    return len(records)
