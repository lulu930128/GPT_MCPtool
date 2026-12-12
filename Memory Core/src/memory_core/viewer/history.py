"""Owner's calendar and comparisons. All record selection and counts come from Core."""

import calendar
import tkinter as tk
from datetime import datetime, timedelta
from functools import partial
from tkinter import filedialog, messagebox, ttk
from tkinter.scrolledtext import ScrolledText
from typing import Any
from zoneinfo import ZoneInfo

from memory_core.viewer.theme import (
    ACCENT,
    ACCENT_SOFT,
    BG,
    FONT_MONO,
    FONT_UI,
    INK,
    MUTED,
    NAVY,
    SURFACE,
)

ZONE = ZoneInfo("Asia/Taipei")


def period(year: int, month: int, day: int = 0) -> dict[str, str]:
    start = datetime(year, month or 1, day or 1, tzinfo=ZONE)
    if day:
        end = start + timedelta(days=1)
    elif month:
        end = start.replace(year=year + int(month == 12), month=month % 12 + 1)
    else:
        end = start.replace(year=year + 1)
    return {"start": start.isoformat(), "end": end.isoformat()}


class HistoryWindow(tk.Toplevel):
    def __init__(self, owner: Any, anniversary: bool = False) -> None:
        super().__init__(owner._root, bg=BG)
        self.owner = owner
        self.title("我的回顧 · Memory Core")
        self.geometry("1120x720")
        self.minsize(940, 610)
        self.columnconfigure(1, weight=1)
        self.rowconfigure(1, weight=1)
        self.cursor = datetime.now(ZONE).replace(day=1)
        self.serial = 0
        self.offset = 0
        self.mode = "anniversary" if anniversary else "month"
        self.day = 0
        self.rows: list[dict[str, Any]] = []
        self.markers: dict[str, int] = {}
        self.topic = tk.StringVar(self)
        self.heading = tk.StringVar(self)
        self.caption = tk.StringVar(self)
        self.stats = tk.StringVar(self)
        header = tk.Frame(self, bg=NAVY, padx=18, pady=14)
        header.grid(row=0, column=0, columnspan=2, sticky="ew")
        tk.Label(header, text="我的回顧", bg=NAVY, fg=SURFACE, font=(FONT_UI, 16, "bold")).pack(
            side="left"
        )
        for name, key in [
            ("月曆", "month"),
            ("年度比較", "year"),
            ("歷年今天", "anniversary"),
            ("日期未定", "unknown"),
        ]:
            ttk.Button(header, text=name, command=partial(self.show, key)).pack(
                side="left", padx=(9, 0)
            )
        ttk.Button(header, text="查詢", command=lambda: self.show(self.mode)).pack(side="right")
        entry = ttk.Entry(header, textvariable=self.topic, width=20)
        entry.pack(side="right", padx=6)
        entry.bind("<Return>", lambda _: self.show(self.mode))
        tk.Label(header, text="主題", fg=SURFACE, bg=NAVY).pack(side="right")
        side = tk.Frame(self, bg=SURFACE, padx=14, pady=14)
        side.grid(row=1, column=0, sticky="ns", padx=12, pady=12)
        nav = tk.Frame(side, bg=SURFACE)
        nav.pack(fill="x")
        ttk.Button(nav, text="‹", width=4, command=lambda: self.move(-1)).pack(side="left")
        ttk.Button(nav, text="›", width=4, command=lambda: self.move(1)).pack(side="right")
        tk.Label(
            nav, textvariable=self.heading, bg=SURFACE, fg=INK, font=(FONT_UI, 14, "bold")
        ).pack()
        self.gridbox = tk.Frame(side, bg=SURFACE)
        self.gridbox.pack(pady=10)
        tk.Label(
            side, text="下排數字為當日紀錄數，概略日期另列於清單。", bg=SURFACE, fg=MUTED
        ).pack()
        ttk.Separator(side).pack(fill="x", pady=12)
        tk.Label(
            side,
            textvariable=self.stats,
            bg=SURFACE,
            fg=INK,
            font=(FONT_UI, 11),
            justify="left",
            wraplength=305,
        ).pack(anchor="w")
        right = ttk.Frame(self, padding=(0, 12, 12, 12))
        right.grid(row=1, column=1, sticky="nsew")
        right.columnconfigure(0, weight=1)
        right.rowconfigure(1, weight=3)
        right.rowconfigure(3, weight=2)
        ttk.Label(right, textvariable=self.caption, font=(FONT_UI, 12, "bold")).grid(
            row=0, column=0, sticky="w", pady=6
        )
        self.listing = ttk.Treeview(right, columns=("date", "title"), show="headings", height=9)
        self.listing.heading("date", text="發生日期")
        self.listing.heading("title", text="事件與狀態")
        self.listing.column("date", width=126, stretch=False)
        self.listing.column("title", width=330)
        self.listing.grid(row=1, column=0, sticky="nsew")
        scroll = ttk.Scrollbar(right, command=self.listing.yview)
        scroll.grid(row=1, column=1, sticky="ns")
        self.listing.configure(yscrollcommand=scroll.set)
        self.listing.bind("<<TreeviewSelect>>", lambda _: self.describe())
        self.listing.bind("<Double-1>", lambda _: self.open_record())
        actions = ttk.Frame(right)
        actions.grid(row=2, column=0, sticky="ew", pady=8)
        for label, cmd in [
            ("開啟紀錄", self.open_record),
            ("加入附件", self.upload),
            ("下載附件", self.files),
        ]:
            ttk.Button(actions, text=label, command=cmd).pack(side="left", padx=2)
        self.next = ttk.Button(actions, text="下一頁", command=lambda: self.load(self.offset + 30))
        self.prev = ttk.Button(actions, text="上一頁", command=lambda: self.load(self.offset - 30))
        self.next.pack(side="right")
        self.prev.pack(side="right")
        self.detail = ScrolledText(
            right,
            height=7,
            width=42,
            wrap="word",
            font=(FONT_UI, 11),
            padx=14,
            pady=12,
            fg=INK,
            relief="flat",
            state="disabled",
        )
        self.detail.grid(row=3, column=0, sticky="nsew")
        self.bind("<Escape>", lambda _: self.destroy())
        self.show(self.mode)

    def move(self, amount: int) -> None:
        y, m = divmod(
            self.cursor.year * 12
            + self.cursor.month
            - 1
            + amount * (12 if self.mode == "year" else 1),
            12,
        )
        if 2 <= y <= 9998:
            self.cursor = self.cursor.replace(year=y, month=m + 1)
            self.show("year" if self.mode == "year" else "month")

    def show(self, mode: str, day: int = 0) -> None:
        self.mode = mode
        self.day = day
        self.load(0)

    def calendar(self) -> None:
        for child in self.gridbox.winfo_children():
            child.destroy()
        self.heading.set(self.cursor.strftime("%Y 年 %m 月"))
        for col, c in enumerate("一二三四五六日"):
            tk.Label(self.gridbox, text=c, bg=SURFACE, fg=MUTED).grid(row=0, column=col)
        for week, days in enumerate(
            calendar.Calendar().monthdayscalendar(self.cursor.year, self.cursor.month), 1
        ):
            for col, d in enumerate(days):
                if d:
                    count = self.markers.get(self.cursor.replace(day=d).date().isoformat(), 0)
                    tk.Button(
                        self.gridbox,
                        text=f"{d}\n{count or ' '}",
                        width=4,
                        height=2,
                        font=(FONT_MONO, 10),
                        relief="flat",
                        bg=ACCENT if d == self.day else ACCENT_SOFT if count else BG,
                        fg=SURFACE if d == self.day else INK,
                        command=partial(self.show, "day", d),
                    ).grid(row=week, column=col, padx=1, pady=1)

    def load(self, offset: int) -> None:
        self.serial += 1
        ticket = self.serial
        self.offset = offset
        year = self.cursor.year
        mode = self.mode
        body: dict[str, Any] = {"topic": self.topic.get().strip() or None, "offset": offset}
        previous = None
        if mode == "unknown":
            body["undated_only"] = True
        elif mode == "anniversary":
            body["purpose"] = "anniversary"
        elif mode == "year":
            body.update(period(year, 0))
            previous = dict(body, **period(year - 1, 0), offset=0, limit=1)
        else:
            body.update(period(year, self.cursor.month, self.day))
        self.caption.set("正在讀取回顧…")
        self.stats.set("")
        self.rows = []
        self.listing.delete(*self.listing.get_children())
        self.describe()
        self.prev.state(["disabled"])
        self.next.state(["disabled"])

        def work() -> Any:
            get = self.owner._client.history
            return get(body), get(previous) if previous else None

        def ready(results: Any) -> None:
            if not self.winfo_exists() or ticket != self.serial:
                return
            result, old = results
            self.rows = result["items"]
            if mode != "day":
                self.markers = result["day_counts"] if mode in ("month", "year") else {}
            self.calendar()
            name = {
                "year": f"{year} 年",
                "month": f"{year} 年 {self.cursor.month} 月",
                "day": f"{self.cursor.month} 月 {self.day} 日",
                "unknown": "日期未定",
                "anniversary": "歷年今天",
            }[mode]
            total = result["total"]
            self.caption.set(
                f"{name}　{total} 筆"
                + (
                    f"　顯示 {offset + 1}–{offset + len(self.rows)}"
                    if self.rows
                    else "　查無符合紀錄"
                )
            )
            notes = [f"自述完成 {result['reported_completions']} 筆"]
            if old:
                delta = total - old["total"]
                notes.extend(
                    [
                        f"{year - 1} 年共 {old['total']} 筆，"
                        f"當年自述完成 {old['reported_completions']} 筆",
                        f"紀錄數比前一年 {delta:+d} 筆"
                        if not (old["truncated_scan"] or result["truncated_scan"])
                        else "資料不完整，略過比較",
                    ]
                )
            for trend in result.get("growth", [])[:2]:
                notes.append(f"{trend['journey'][:24]} · 自述完成 {trend['reports']} 筆")
            if result["truncated_scan"]:
                notes.append("已達查詢上限，僅顯示部分紀錄。")
            if mode != "unknown" and result["unknown_date_matches"]:
                notes.append(f"另有 {result['unknown_date_matches']} 筆日期未定")
            if result["suggestions"]:
                notes.append("選取進行中或受阻的紀錄，可以查看回顧問題。")
            self.stats.set("\n\n".join(notes))
            self.prompts = {s["record_id"]: s["suggestion"] for s in result["suggestions"]}
            for i, r in enumerate(self.rows):
                label = r["event_local_date"] or ("概略日期" if r["occurred_start"] else "日期未定")
                self.listing.insert(
                    "", "end", iid=str(i), values=(label, r["title"].replace("\n", " "))
                )
            if self.rows:
                self.listing.selection_set("0")
                self.describe()
            if offset:
                self.prev.state(["!disabled"])
            if result["next_offset"] is not None:
                self.next.state(["!disabled"])

        self.owner._submit("讀取個人回顧", work, ready)

    def selected(self) -> dict[str, Any] | None:
        selected = self.listing.selection()
        return self.rows[int(selected[0])] if selected and self.rows else None

    def describe(self) -> None:
        r = self.selected()
        lines = []
        if r:
            lines = [
                r["title"],
                f"{r['domain']}  ·  {r['progress_status']}  ·  {r['verification_status']}",
                f"時間精度 {r['date_precision']}　{r['occurred_start'] or '未知'}",
                f"登錄時間 {r['recorded_at']}",
                f"{r['record_id']}  v{r['version']}",
            ]
            lines.extend(f"{s['evidence_kind']} · {s['source_event_id']}" for s in r["sources"])
            if r["record_id"] in self.prompts:
                lines.append(self.prompts[r["record_id"]])
        self.detail.configure(state="normal")
        self.detail.delete("1.0", "end")
        self.detail.insert("1.0", "\n".join(lines))
        self.detail.configure(state="disabled")

    def open_record(self) -> None:
        if row := self.selected():
            self.owner._open_target("record", row["record_id"])
            self.destroy()

    def upload(self) -> None:
        if not (row := self.selected()):
            return
        path = filedialog.askopenfilename(parent=self, title="選擇附件，請勿加入機密或憑證")
        if path and messagebox.askyesno(
            "加入附件", f"將選取的檔案保存至「{row['title']}」第 {row['version']} 版？", parent=self
        ):
            self.owner._submit(
                "加入附件",
                lambda: self.owner._client.attach_file(row, path),
                lambda _: messagebox.showinfo(
                    "附件", "已保存並核對檔案雜湊。", parent=self.owner._root
                ),
            )

    def files(self) -> None:
        if not (row := self.selected()):
            return

        def choose(files: list[dict[str, Any]]) -> None:
            if not self.winfo_exists():
                return
            if not files:
                messagebox.showinfo("附件", "此版本沒有附件。", parent=self)
                return
            dialog = tk.Toplevel(self)
            dialog.title("選擇附件")
            box = tk.Listbox(dialog, width=62)
            box.pack(fill="both", expand=True)
            for f in files:
                box.insert("end", f"{f['filename']}   {f['size']} bytes")

            def save() -> None:
                selection = box.curselection()  # type: ignore[no-untyped-call]  # Tk stub
                if not selection:
                    return
                item = files[selection[0]]
                path = filedialog.asksaveasfilename(
                    parent=dialog, title="另存為新檔案", initialfile=item["filename"]
                )
                if path:
                    self.owner._submit(
                        "下載附件",
                        lambda: self.owner._client.save_attachment(item, path),
                        lambda _: messagebox.showinfo(
                            "附件", "已下載並核對檔案雜湊。", parent=self.owner._root
                        ),
                    )
                    dialog.destroy()

            ttk.Button(dialog, text="另存新檔", command=save).pack()

        self.owner._submit("讀取附件", lambda: self.owner._client.attachments(row), choose)
