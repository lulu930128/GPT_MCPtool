"""Hidden Tk smoke against the real isolated history route, without Viewer settings."""

import tkinter as tk
from datetime import datetime
from types import SimpleNamespace

import pytest

from memory_core.viewer.history import ZONE, HistoryWindow, period


def test_calendar_click_and_comparison(client, admin_headers):
    try:
        root = tk.Tk()
        root.withdraw()
    except tk.TclError:
        pytest.skip("Requires Tk")
    calls = []

    def read(body):
        response = client.post("/api/v1/history/query", headers=admin_headers, json=body)
        assert response.status_code == 200, response.text
        return response.json()

    owner = SimpleNamespace(
        _root=root,
        _client=SimpleNamespace(history=read),
        _submit=lambda label, work, done: done(work()),
        _open_target=lambda kind, key: calls.append(key),
    )
    try:
        now = datetime.now(ZONE)
        record = client.post(
            "/api/v1/records",
            headers=admin_headers,
            json={
                "kind": "event",
                "title": "整理旅行照片",
                "occurred_start": now.isoformat(),
                "date_precision": "day",
            },
        ).json()
        window = HistoryWindow(owner)
        window.withdraw()
        root.update_idletasks()
        assert window.markers[now.date().isoformat()] == 1
        assert "整理旅行照片" in window.detail.get("1.0", "end")
        assert window.listing.winfo_reqwidth() < window.winfo_reqwidth()
        buttons = [b for b in window.gridbox.winfo_children() if isinstance(b, tk.Button)]
        next(b for b in buttons if b.cget("text") == f"{now.day}\n1").invoke()
        assert window.mode == "day" and window.rows[0]["record_id"] == record["id"]
        window.show("year")
        assert "+1" in window.stats.get()
        window.show("unknown")
        assert not window.rows
        window.show("month")
        window.open_record()
        assert calls == [record["id"]]
        assert period(2024, 2, 29)["end"].startswith("2024-03-01")
    finally:
        root.destroy()
