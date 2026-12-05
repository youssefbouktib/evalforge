"""Runs a benchmark end to end: design -> answer (candidates in parallel) -> judge (as answers arrive) -> report.

Also computes the statistics: leaderboard, per-skill scores, failure types, suspicious tasks, and how often the
Judge agrees with a human grader (percent agreement and Cohen's kappa on per-criterion verdicts).
"""
from __future__ import annotations

import logging
import queue
import threading
import time
import traceback
from collections import Counter, defaultdict

from . import agents
from .config import Settings
from .db import DB
from .llm import LLMError, Provider

log = logging.getLogger("evalforge.pipeline")
DESIGN_BATCH = 4
RETRY_PAUSE_S = 20.0
ABANDONED_AFTER_S = 600.0   # step mode: a run nobody has advanced for 10 minutes is given up


class Pipeline:
    def __init__(self, db: DB, provider: Provider, settings: Settings):
        self.db, self.provider, self.settings = db, provider, settings
        self._threads: dict[str, threading.Thread] = {}
        # step mode (hosts without background threads, e.g. PythonAnywhere): the page advances the run
        self._step_lock = threading.Lock()
        self._design_failures: Counter = Counter()
        self._retried: set[tuple[int, str]] = set()
        self._touched: dict[str, float] = {}

    def config(self) -> dict:
        s = self.settings
        return {"provider": s.provider, "designer": s.designer_model, "judge": s.judge_model,
                "analyst": s.analyst_model, "candidates": list(s.candidate_models)}

    def start(self, domain: str, n_tasks: int, notes: str = "", candidates: list[str] | None = None) -> str:
        cfg = self.config()
        if candidates:
            cfg["candidates"] = candidates
        rid = self.db.create_run(domain, notes, n_tasks, cfg)
        if self.settings.step_mode:
            self.db.update_run(rid, status="designing", total=n_tasks, done=0,
                               stage_msg="Designer agent is writing tasks and rubrics")
            self._touched[rid] = time.time()
            return rid
        t = threading.Thread(target=self.run, args=(rid,), daemon=True, name=f"run-{rid}")
        self._threads[rid] = t
        t.start()
        return rid

    # ------------------------------------------------------------------ the run
    def run(self, rid: str) -> None:
        try:
            self._run(rid)
        except Exception as e:  # noqa: BLE001 - any failure ends the run with a readable message
            log.error("run %s failed: %s\n%s", rid, e, traceback.format_exc())
            self.db.update_run(rid, status="failed", error=str(e)[:500], finished_at=time.time())

    def _run(self, rid: str) -> None:
        run = self.db.get_run(rid)
        cfg, n = run["config"], run["n_tasks"]
        models = cfg["candidates"]

        # 1. Designer writes the exam, a few tasks per call.
        self.db.update_run(rid, status="designing", stage_msg="Designer agent is writing tasks and rubrics",
                           total=n, done=0)
        tasks: list[dict] = []
        failures = 0
        while len(tasks) < n and failures < 3:
            want = min(DESIGN_BATCH, n - len(tasks))
            try:
                batch, _used = agents.design_tasks(self.provider, cfg["designer"], run["domain"], want,
                                                   [t["title"] for t in tasks], run["notes"])
            except (ValueError, LLMError) as e:
                failures += 1
                log.warning("design batch failed: %s", e)
                continue
            for t in batch:
                t["id"] = self.db.add_task(rid, len(tasks), t)
                tasks.append(t)
            self.db.update_run(rid, done=len(tasks))
        if not tasks:
            raise RuntimeError("The Designer agent could not write any valid task.")

        # 2 + 3. Each candidate answers in its own thread; one Judge thread grades answers as they arrive.
        total = len(tasks) * len(models) * 2
        self.db.update_run(rid, status="evaluating", total=total, done=0,
                           stage_msg=f"{len(models)} models are answering {len(tasks)} tasks; the Judge grades as they finish")
        to_judge: queue.Queue = queue.Queue()

        def candidate(model: str) -> None:
            def attempt(t: dict) -> tuple[str, str | None, int]:
                t0 = time.monotonic()
                try:
                    text, _ = agents.answer_task(self.provider, model, t)
                    return text, None, int((time.monotonic() - t0) * 1000)
                except LLMError as e:
                    return "", str(e)[:300], int((time.monotonic() - t0) * 1000)

            failed = []
            for t in tasks:
                text, err, ms = attempt(t)
                if err:
                    failed.append(t)   # retried at the end, once the model's per-minute quota has recovered
                    continue
                aid = self.db.add_answer(rid, t["id"], model, text, ms, None)
                self.db.bump_progress(rid)
                to_judge.put((aid, t, text, model))
            for t in failed:
                time.sleep(RETRY_PAUSE_S)
                text, err, ms = attempt(t)
                aid = self.db.add_answer(rid, t["id"], model, text, ms, err)
                self.db.bump_progress(rid)
                to_judge.put((aid, t, text, model) if not err else (aid, None, "", model))

        def judge() -> None:
            remaining = len(tasks) * len(models)
            while remaining:
                aid, t, text, model = to_judge.get()
                remaining -= 1
                if t is None:
                    # The model could not be reached (rate limit, outage): not graded, rather than scored 0.
                    self.db.bump_progress(rid)
                    continue
                try:
                    verdict, used = agents.judge_answer(self.provider, cfg["judge"], t, text, model)
                    score, max_score = agents.score_verdict(t, verdict["criteria"])
                    self.db.set_verdict(aid, verdict, used, score, max_score)
                except (ValueError, LLMError) as e:
                    self.db.set_verdict(aid, None, None, None, None, error=f"judge failed: {str(e)[:250]}")
                self.db.bump_progress(rid)

        workers = [threading.Thread(target=candidate, args=(m,), daemon=True) for m in models]
        workers.append(threading.Thread(target=judge, daemon=True))
        for w in workers:
            w.start()
        for w in workers:
            w.join()

        # 4. Analyst writes the report from the computed statistics.
        self.db.update_run(rid, status="reporting", stage_msg="Analyst agent is writing the report")
        self.db.update_run(rid, status="done", report=self.report(rid), stage_msg="", finished_at=time.time())

    # ------------------------------------------------------------ step mode
    def step(self, rid: str) -> bool:
        """Do the next unit of work of a run (one LLM call) and return; False when nothing was done.

        Same stages and rules as the threaded run: candidates are never replaced, a failed answer is retried
        once after the others, and an answer that still fails is recorded as not graded rather than 0.
        """
        if not self._step_lock.acquire(blocking=False):
            return False   # another request is already advancing a run
        try:
            run = self.db.get_run(rid)
            if not run or run["status"] in ("done", "failed"):
                return False
            self._touched[rid] = time.time()
            try:
                self._step(run)
            except Exception as e:  # noqa: BLE001
                log.error("run %s failed: %s\n%s", rid, e, traceback.format_exc())
                self.db.update_run(rid, status="failed", error=str(e)[:500], finished_at=time.time())
            return True
        finally:
            self._step_lock.release()

    def _step(self, run: dict) -> None:
        rid, cfg = run["id"], run["config"]
        models = cfg["candidates"]
        tasks = self.db.tasks(rid)

        if run["status"] == "designing":
            if len(tasks) < run["n_tasks"] and self._design_failures[rid] < 3:
                want = min(DESIGN_BATCH, run["n_tasks"] - len(tasks))
                try:
                    batch, _ = agents.design_tasks(self.provider, cfg["designer"], run["domain"], want,
                                                   [t["title"] for t in tasks], run["notes"])
                except (ValueError, LLMError) as e:
                    self._design_failures[rid] += 1
                    log.warning("design batch failed: %s", e)
                    return
                for t in batch:
                    self.db.add_task(rid, len(tasks), t)
                    tasks.append(t)
                self.db.update_run(rid, done=len(tasks))
                return
            if not tasks:
                raise RuntimeError("The Designer agent could not write any valid task.")
            self.db.update_run(rid, status="evaluating", total=len(tasks) * len(models) * 2, done=0,
                               stage_msg=f"{len(models)} models are answering {len(tasks)} tasks; "
                                         "the Judge grades as they finish")
            return

        if run["status"] == "evaluating":
            answers = self.db.answers(rid)
            by_id = {t["id"]: t for t in tasks}
            # grade waiting answers first, so results appear while the rest are still being answered
            for a in answers:
                if a["verdict"] is None and not a["error"]:
                    t = by_id[a["task_id"]]
                    try:
                        verdict, used = agents.judge_answer(self.provider, cfg["judge"], t, a["answer"], a["model"])
                        score, max_score = agents.score_verdict(t, verdict["criteria"])
                        self.db.set_verdict(a["id"], verdict, used, score, max_score)
                    except (ValueError, LLMError) as e:
                        self.db.set_verdict(a["id"], None, None, None, None, error=f"judge failed: {str(e)[:250]}")
                    self.db.bump_progress(rid)
                    return
            done = {(a["task_id"], a["model"]) for a in answers}
            todo = [(t, m) for t in tasks for m in models if (t["id"], m) not in done]
            if todo:
                # models take turns, so no single model's per-minute quota is hit; failed pairs go last
                todo.sort(key=lambda p: ((p[0]["id"], p[1]) in self._retried, p[0]["idx"]))
                t, m = todo[0]
                second_try = (t["id"], m) in self._retried
                t0 = time.monotonic()
                try:
                    text, err = agents.answer_task(self.provider, m, t)[0], None
                except LLMError as e:
                    text, err = "", str(e)[:300]
                ms = int((time.monotonic() - t0) * 1000)
                if err and not second_try:
                    self._retried.add((t["id"], m))
                    return
                self.db.add_answer(rid, t["id"], m, text, ms, err)
                self.db.bump_progress(rid, 2 if err else 1)   # not reachable: nothing for the Judge to do
                return
            self.db.update_run(rid, status="reporting", stage_msg="Analyst agent is writing the report")
            return

        if run["status"] == "reporting":
            self.db.update_run(rid, status="done", report=self.report(rid), stage_msg="", finished_at=time.time())

    def abandoned(self, run: dict) -> bool:
        last = self._touched.get(run["id"], run["created_at"])
        return self.settings.step_mode and time.time() - last > ABANDONED_AFTER_S

    def report(self, rid: str) -> dict:
        """Analyst report from the current statistics (also used to regenerate it after a human review)."""
        run = self.db.get_run(rid)
        tasks, answers = self.db.tasks(rid), self.db.answers(rid)
        stats = add_sample_feedback(compute_stats(tasks, answers, run["config"]["candidates"]), answers)
        try:
            report, used = agents.write_report(self.provider, run["config"]["analyst"], run["domain"],
                                               analyst_view(stats))
            report["model"] = used
            return report
        except (ValueError, LLMError) as e:
            return {"headline": "The Analyst agent could not write a report; see the numbers below.",
                    "models": [], "benchmark_quality": "", "recommendation": "", "error": str(e)[:300]}


# ---------------------------------------------------------------------- statistics

def is_excluded(t: dict) -> bool:
    return bool((t.get("review") or {}).get("excluded"))


def compute_stats(tasks: list[dict], answers: list[dict], models: list[str]) -> dict:
    n_excluded = sum(is_excluded(t) for t in tasks)
    tasks = [t for t in tasks if not is_excluded(t)]
    by_task = {t["id"]: t for t in tasks}
    answers = [a for a in answers if a["task_id"] in by_task]
    per_model: dict[str, dict] = {}
    task_scores: dict[int, dict[str, float]] = defaultdict(dict)
    for m in models:
        rows = [a for a in answers if a["model"] == m]
        graded = [a for a in rows if a["score"] is not None and a["max_score"]]
        pcts = [a["score"] / a["max_score"] for a in graded]
        skills: dict[str, list[float]] = defaultdict(list)
        diffs: dict[str, list[float]] = defaultdict(list)
        for a in graded:
            t = by_task.get(a["task_id"])
            if t:
                skills[t["skill"]].append(a["score"] / a["max_score"])
                diffs[t["difficulty"]].append(a["score"] / a["max_score"])
            task_scores[a["task_id"]][m] = a["score"] / a["max_score"]
        lat = [a["latency_ms"] for a in rows if a["latency_ms"] and not a["error"]]
        per_model[m] = {
            "model": m,
            "score_pct": round(100 * sum(pcts) / len(pcts), 1) if pcts else None,
            "graded": len(graded),
            "errors": sum(1 for a in rows if a["error"]),
            # only answers that failed: during a run, answers waiting for the Judge are not "not graded"
            "not_graded": sum(1 for a in rows if a["score"] is None and a["error"]),
            "avg_latency_ms": int(sum(lat) / len(lat)) if lat else None,
            "by_skill": {k: round(100 * sum(v) / len(v), 1) for k, v in sorted(skills.items())},
            "by_difficulty": {k: round(100 * sum(v) / len(v), 1) for k, v in sorted(diffs.items())},
            "failures": dict(Counter(a["verdict"]["failure_type"] for a in graded if a["verdict"])),
        }
    leaderboard = sorted(per_model.values(), key=lambda r: -(r["score_pct"] if r["score_pct"] is not None else -1))

    flags = []
    for tid, sc in task_scores.items():
        if len(sc) < 2:
            continue
        vals = list(sc.values())
        if min(vals) >= 0.9:
            flags.append({"task_id": tid, "title": by_task[tid]["title"], "flag": "too_easy",
                          "why": "every model scored 90% or more: it does not separate the models"})
        elif max(vals) <= 0.1:
            flags.append({"task_id": tid, "title": by_task[tid]["title"], "flag": "check_rubric",
                          "why": "every model scored 10% or less: the task or its rubric may be wrong"})
        elif max(vals) - min(vals) >= 0.5:
            flags.append({"task_id": tid, "title": by_task[tid]["title"], "flag": "discriminative",
                          "why": "scores differ by 50 points or more: a good task for telling models apart"})
    return {"leaderboard": leaderboard, "task_flags": flags, "agreement": agreement(tasks, answers),
            "n_tasks": len(tasks), "n_excluded": n_excluded, "models": models}


def analyst_view(stats: dict) -> dict:
    """What the Analyst sees: the numbers, plus a few grader comments on the weakest answers per model."""
    return {"leaderboard": stats["leaderboard"], "task_flags": stats["task_flags"],
            "n_tasks": stats["n_tasks"], "sample_feedback": stats.get("sample_feedback", {})}


def agreement(tasks: list[dict], answers: list[dict]) -> dict:
    """Judge vs human, criterion by criterion, over every answer a person has graded."""
    pairs: list[tuple[bool, bool]] = []
    score_pairs = []
    by_task = {t["id"]: t for t in tasks}
    for a in answers:
        if not a["human"] or not a["verdict"]:
            continue
        human = {int(c["id"]): bool(c["met"]) for c in a["human"].get("criteria", [])}
        for c in a["verdict"]["criteria"]:
            if c["id"] in human:
                pairs.append((c["met"], human[c["id"]]))
        t = by_task.get(a["task_id"])
        if t and a["max_score"]:
            hs, _ = agents.score_verdict(t, [{"id": i, "met": v} for i, v in human.items()])
            score_pairs.append({"answer_id": a["id"], "judge": a["score"], "human": hs, "max": a["max_score"]})
    n = len(pairs)
    if not n:
        return {"criteria_compared": 0, "answers_compared": 0, "percent": None, "kappa": None, "scores": []}
    agree = sum(j == h for j, h in pairs) / n
    pj = sum(j for j, _ in pairs) / n
    ph = sum(h for _, h in pairs) / n
    pe = pj * ph + (1 - pj) * (1 - ph)
    kappa = (agree - pe) / (1 - pe) if pe < 1 else 1.0
    return {"criteria_compared": n, "answers_compared": len(score_pairs), "percent": round(100 * agree, 1),
            "kappa": round(kappa, 2), "scores": score_pairs}


def add_sample_feedback(stats: dict, answers: list[dict]) -> dict:
    """Attach the two lowest-scoring graded answers' feedback per model (for the Analyst)."""
    out: dict[str, list[str]] = {}
    for m in stats["models"]:
        graded = sorted((a for a in answers if a["model"] == m and a["verdict"] and a["max_score"]),
                        key=lambda a: a["score"] / a["max_score"])
        out[m] = [a["verdict"]["feedback"] for a in graded[:2] if a["verdict"]["feedback"]]
    stats["sample_feedback"] = out
    return stats
