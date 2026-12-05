"""HTTP API (Flask) and static hosting of the built React frontend."""
from __future__ import annotations

import json
import logging
from pathlib import Path

from flask import Flask, Response, jsonify, request, send_from_directory

from .config import ROOT, Settings
from .db import DB
from .llm import make_provider
from .pipeline import Pipeline, add_sample_feedback, compute_stats

DIST = ROOT / "frontend" / "dist"
SAMPLE = ROOT / "backend" / "sample" / "sample_run.json"   # a real run, shown to visitors without spending quota
MAX_DOMAIN = 200
MAX_NOTES = 500


def create_app(settings: Settings | None = None, provider=None, db: DB | None = None) -> Flask:
    settings = settings or Settings.from_env()
    db = db or DB(settings.db_path)
    if not settings.step_mode:   # in step mode a run's state is all in the database, so it survives a restart
        db.fail_unfinished()
    if settings.load_sample and SAMPLE.is_file() and not db.has_sample():
        db.import_run(json.loads(SAMPLE.read_text(encoding="utf-8")))
    pipe = Pipeline(db, provider or make_provider(settings), settings)
    app = Flask(__name__, static_folder=None)
    app.config["pipeline"] = pipe

    def bad(msg: str, code: int = 400):
        return jsonify({"error": msg}), code

    def full_run(rid: str) -> dict | None:
        run = db.get_run(rid)
        if not run:
            return None
        tasks, answers = db.tasks(rid), db.answers(rid)
        run["tasks"], run["answers"] = tasks, answers
        run["stats"] = add_sample_feedback(compute_stats(tasks, answers, run["config"]["candidates"]), answers)
        return run

    @app.get("/api/health")
    def health():
        return jsonify({"ok": True, **pipe.config(), "max_tasks": settings.max_tasks, "step_mode": settings.step_mode})

    @app.get("/api/runs")
    def runs():
        return jsonify([{k: r[k] for k in ("id", "domain", "status", "n_tasks", "done", "total", "created_at",
                                           "is_sample", "config")} for r in db.list_runs()])

    @app.post("/api/runs")
    def start_run():
        body = request.get_json(silent=True) or {}
        domain = str(body.get("domain", "")).strip()
        notes = str(body.get("notes", "")).strip()
        if not 3 <= len(domain) <= MAX_DOMAIN:
            return bad(f"Domain must be 3 to {MAX_DOMAIN} characters.")
        if len(notes) > MAX_NOTES:
            return bad(f"Notes must be at most {MAX_NOTES} characters.")
        try:
            n = int(body.get("n_tasks", 8))
        except (TypeError, ValueError):
            return bad("n_tasks must be a number.")
        if not 1 <= n <= settings.max_tasks:
            return bad(f"n_tasks must be between 1 and {settings.max_tasks}.")
        cands = body.get("candidates") or None
        if cands is not None:
            if not isinstance(cands, list) or not cands or any(c not in settings.candidate_models for c in cands):
                return bad("candidates must be a non-empty subset of: " + ", ".join(settings.candidate_models))
        for r in db.list_runs():
            if r["status"] not in ("done", "failed") and pipe.abandoned(r):
                db.update_run(r["id"], status="failed", error="Stopped: the page was closed before the run finished.")
        active = [r for r in db.list_runs() if r["status"] not in ("done", "failed")]
        if active:
            return bad("A run is already in progress; the free model quota allows one at a time.", 409)
        rid = pipe.start(domain, n, notes, cands)
        return jsonify({"id": rid}), 201

    @app.post("/api/runs/<rid>/step")
    def step_run(rid: str):
        if not settings.step_mode:
            return jsonify({"advanced": False})
        if not db.get_run(rid):
            return bad("Run not found.", 404)
        return jsonify({"advanced": pipe.step(rid)})

    @app.get("/api/runs/<rid>")
    def get_run(rid: str):
        run = full_run(rid)
        return jsonify(run) if run else bad("Run not found.", 404)

    @app.delete("/api/runs/<rid>")
    def delete_run(rid: str):
        run = db.get_run(rid)
        if not run:
            return bad("Run not found.", 404)
        if run["is_sample"]:
            return bad("The sample run cannot be deleted.", 403)
        if run["status"] not in ("done", "failed"):
            return bad("Wait for the run to finish before deleting it.", 409)
        db.delete_run(rid)
        return jsonify({"ok": True})

    @app.put("/api/answers/<int:aid>/human")
    def human_grade(aid: int):
        """A person grades the same rubric, to measure how far the Judge can be trusted."""
        a = db.answer(aid)
        if not a:
            return bad("Answer not found.", 404)
        body = request.get_json(silent=True) or {}
        if body.get("clear"):
            db.set_human(aid, None)
            return jsonify({"ok": True})
        crit = body.get("criteria")
        task = next((t for t in db.tasks(a["run_id"]) if t["id"] == a["task_id"]), None)
        ids = {c["id"] for c in task["rubric"]} if task else set()
        if not isinstance(crit, list) or {int(c.get("id", -1)) for c in crit if isinstance(c, dict)} != ids:
            return bad("Give a met true/false for every rubric criterion.")
        db.set_human(aid, {"criteria": [{"id": int(c["id"]), "met": bool(c.get("met"))} for c in crit]})
        return jsonify({"ok": True})

    @app.post("/api/runs/<rid>/report")
    def regenerate_report(rid: str):
        """Ask the Analyst again, e.g. after excluding tasks or when the first attempt hit a rate limit."""
        run = db.get_run(rid)
        if not run:
            return bad("Run not found.", 404)
        if run["status"] != "done":
            return bad("The run is not finished.", 409)
        if run["is_sample"]:
            return bad("The sample run's report is fixed.", 403)
        report = pipe.report(rid)
        db.update_run(rid, report=report)
        return jsonify(report)

    @app.put("/api/tasks/<int:tid>/review")
    def review_task(tid: int):
        """A person reviews a task the Designer wrote; an excluded task leaves every score."""
        t = db.task(tid)
        if not t:
            return bad("Task not found.", 404)
        body = request.get_json(silent=True) or {}
        note = str(body.get("note", "")).strip()
        if len(note) > MAX_NOTES:
            return bad(f"Note must be at most {MAX_NOTES} characters.")
        db.set_review(tid, bool(body.get("excluded")), note)
        return jsonify({"ok": True})

    @app.get("/api/runs/<rid>/export.jsonl")
    def export(rid: str):
        """The benchmark itself (tasks, references, rubrics), reusable in any eval harness."""
        if not db.get_run(rid):
            return bad("Run not found.", 404)
        lines = [json.dumps({k: t[k] for k in ("title", "skill", "difficulty", "prompt", "reference_answer", "rubric")},
                            ensure_ascii=False) for t in db.tasks(rid)
                 if not (t.get("review") or {}).get("excluded")]   # the curated benchmark: excluded tasks left out
        return Response("\n".join(lines) + "\n", mimetype="application/jsonl",
                        headers={"Content-Disposition": f'attachment; filename="evalforge-{rid}.jsonl"'})

    @app.get("/api/runs/<rid>/results.json")
    def results(rid: str):
        run = full_run(rid)
        if not run:
            return bad("Run not found.", 404)
        return Response(json.dumps(run, ensure_ascii=False, indent=1), mimetype="application/json",
                        headers={"Content-Disposition": f'attachment; filename="evalforge-results-{rid}.json"'})

    @app.get("/", defaults={"path": ""})
    @app.get("/<path:path>")
    def spa(path: str):
        if path.startswith("api/"):
            return bad("Not found.", 404)
        if path and (DIST / path).is_file():
            return send_from_directory(DIST, path)
        if (DIST / "index.html").is_file():
            return send_from_directory(DIST, "index.html")
        return Response("Frontend not built. Run: cd frontend && npm install && npm run build", mimetype="text/plain")

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    return app
