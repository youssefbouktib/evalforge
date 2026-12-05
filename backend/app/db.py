"""SQLite storage: runs, the tasks the Designer wrote, and one row per (task, candidate model) answer and grade."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  n_tasks INTEGER NOT NULL,
  status TEXT NOT NULL,            -- queued, designing, evaluating, reporting, done, failed
  stage_msg TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL,            -- models used, as JSON
  report TEXT,                     -- Analyst report, JSON
  error TEXT,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  finished_at REAL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  data TEXT NOT NULL               -- title, skill, difficulty, prompt, reference_answer, rubric
);
CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  answer TEXT,
  latency_ms INTEGER,
  error TEXT,
  verdict TEXT,                    -- Judge output, JSON
  judge_model TEXT,
  score INTEGER,
  max_score INTEGER,
  human TEXT                       -- a person's per-criterion grades, JSON
);
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);
CREATE INDEX IF NOT EXISTS idx_answers_run ON answers(run_id);
"""


class DB:
    def __init__(self, path: Path | str):
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(self.path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA foreign_keys = ON")
            self._conn.executescript(SCHEMA)
            self._conn.commit()

    def _exec(self, sql: str, args: tuple = ()) -> sqlite3.Cursor:
        with self._lock:
            cur = self._conn.execute(sql, args)
            self._conn.commit()
            return cur

    def _all(self, sql: str, args: tuple = ()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, args).fetchall()]

    # -------------------------------------------------------------- runs
    def create_run(self, domain: str, notes: str, n_tasks: int, config: dict, is_sample: bool = False) -> str:
        rid = uuid.uuid4().hex[:12]
        self._exec("INSERT INTO runs (id, domain, notes, n_tasks, status, config, is_sample, created_at) "
                   "VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)",
                   (rid, domain, notes, n_tasks, json.dumps(config), int(is_sample), time.time()))
        return rid

    def update_run(self, rid: str, **fields: Any) -> None:
        if "report" in fields and fields["report"] is not None:
            fields["report"] = json.dumps(fields["report"], ensure_ascii=False)
        cols = ", ".join(f"{k} = ?" for k in fields)
        self._exec(f"UPDATE runs SET {cols} WHERE id = ?", (*fields.values(), rid))

    def bump_progress(self, rid: str, n: int = 1) -> None:
        self._exec("UPDATE runs SET done = done + ? WHERE id = ?", (n, rid))

    def get_run(self, rid: str) -> dict | None:
        rows = self._all("SELECT * FROM runs WHERE id = ?", (rid,))
        return _run(rows[0]) if rows else None

    def list_runs(self) -> list[dict]:
        return [_run(r) for r in self._all("SELECT * FROM runs ORDER BY is_sample DESC, created_at DESC LIMIT 50")]

    def delete_run(self, rid: str) -> None:
        self._exec("DELETE FROM runs WHERE id = ?", (rid,))

    def fail_unfinished(self) -> None:
        """After a restart, runs that were in progress have no worker any more."""
        self._exec("UPDATE runs SET status = 'failed', error = 'Server restarted during the run.' "
                   "WHERE status NOT IN ('done', 'failed')")

    # -------------------------------------------------------------- tasks
    def add_task(self, rid: str, idx: int, data: dict) -> int:
        return self._exec("INSERT INTO tasks (run_id, idx, data) VALUES (?, ?, ?)",
                          (rid, idx, json.dumps(data, ensure_ascii=False))).lastrowid

    def task(self, tid: int) -> dict | None:
        rows = self._all("SELECT * FROM tasks WHERE id = ?", (tid,))
        return {"id": rows[0]["id"], "idx": rows[0]["idx"], "run_id": rows[0]["run_id"], **json.loads(rows[0]["data"])} if rows else None

    def set_review(self, tid: int, excluded: bool, note: str) -> None:
        """A person's review of a task: excluded tasks do not count in any score."""
        t = self.task(tid)
        data = {k: v for k, v in t.items() if k not in ("id", "idx", "run_id")}
        data["review"] = {"excluded": excluded, "note": note} if (excluded or note) else None
        self._exec("UPDATE tasks SET data = ? WHERE id = ?", (json.dumps(data, ensure_ascii=False), tid))

    def tasks(self, rid: str) -> list[dict]:
        return [{"id": r["id"], "idx": r["idx"], **json.loads(r["data"])}
                for r in self._all("SELECT * FROM tasks WHERE run_id = ? ORDER BY idx", (rid,))]

    # -------------------------------------------------------------- answers
    def add_answer(self, rid: str, task_id: int, model: str, answer: str | None, latency_ms: int | None,
                   error: str | None) -> int:
        return self._exec("INSERT INTO answers (run_id, task_id, model, answer, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?)",
                          (rid, task_id, model, answer, latency_ms, error)).lastrowid

    def set_verdict(self, aid: int, verdict: dict | None, judge_model: str | None, score: int | None,
                    max_score: int | None, error: str | None = None) -> None:
        self._exec("UPDATE answers SET verdict = ?, judge_model = ?, score = ?, max_score = ?, "
                   "error = COALESCE(?, error) WHERE id = ?",
                   (json.dumps(verdict, ensure_ascii=False) if verdict else None, judge_model, score, max_score,
                    error, aid))

    def set_human(self, aid: int, human: dict | None) -> None:
        self._exec("UPDATE answers SET human = ? WHERE id = ?", (json.dumps(human) if human else None, aid))

    def answers(self, rid: str) -> list[dict]:
        return [_answer(r) for r in self._all("SELECT * FROM answers WHERE run_id = ? ORDER BY task_id, model", (rid,))]

    def has_sample(self) -> bool:
        return bool(self._all("SELECT 1 FROM runs WHERE is_sample = 1 LIMIT 1"))

    def import_run(self, data: dict) -> str:
        """Load a finished run exported as results.json, marked as the sample run (human grades are dropped)."""
        rid = self.create_run(data["domain"], data.get("notes", ""), data["n_tasks"], data["config"], is_sample=True)
        self.update_run(rid, status="done", report=data.get("report"), created_at=data.get("created_at", time.time()),
                        finished_at=data.get("finished_at"), total=data.get("total", 0), done=data.get("done", 0))
        ids = {}
        for t in data["tasks"]:
            ids[t["id"]] = self.add_task(rid, t["idx"], {k: v for k, v in t.items() if k not in ("id", "idx")})
        for a in data["answers"]:
            aid = self.add_answer(rid, ids[a["task_id"]], a["model"], a["answer"], a["latency_ms"], a["error"])
            self.set_verdict(aid, a["verdict"], a["judge_model"], a["score"], a["max_score"])
        return rid

    def answer(self, aid: int) -> dict | None:
        rows = self._all("SELECT * FROM answers WHERE id = ?", (aid,))
        return _answer(rows[0]) if rows else None


def _run(r: dict) -> dict:
    r["config"] = json.loads(r["config"])
    r["report"] = json.loads(r["report"]) if r["report"] else None
    r["is_sample"] = bool(r["is_sample"])
    return r


def _answer(r: dict) -> dict:
    r["verdict"] = json.loads(r["verdict"]) if r["verdict"] else None
    r["human"] = json.loads(r["human"]) if r["human"] else None
    return r
