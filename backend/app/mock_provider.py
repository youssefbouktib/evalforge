"""Offline provider: deterministic replies so the app, the UI and the tests run without any API key."""
from __future__ import annotations

import json

SKILLS = ["diagnosis", "planning", "calculation", "interpretation", "tradeoff"]


class MockProvider:
    name = "mock"

    def chat(self, messages, *, model, json_mode=False, purpose="", context=None, temperature=0.2,
             max_tokens=1500, allow_fallback=False):
        ctx = context or {}
        if purpose == "design":
            off = ctx.get("offset", 0)
            tasks = [{
                "title": f"{ctx.get('domain', 'Domain')} scenario {off + i + 1}",
                "skill": SKILLS[(off + i) % len(SKILLS)],
                "difficulty": "hard" if (off + i) % 2 else "medium",
                "prompt": f"Scenario {off + i + 1} in {ctx.get('domain')}: a team sees a 30% drop in throughput after "
                          "a change. What is the most likely cause and what should they do first?",
                "reference_answer": "Check the change first, measure before and after, roll back if confirmed.",
                "rubric": [
                    {"criterion": "Identifies the recent change as the first suspect", "points": 3, "kind": "required"},
                    {"criterion": "Proposes measuring before and after", "points": 2, "kind": "required"},
                    {"criterion": "Mentions a rollback plan", "points": 1, "kind": "required"},
                    {"criterion": "Recommends buying more hardware without diagnosis", "points": 2, "kind": "penalty"},
                ]} for i in range(ctx.get("n", 1))]
            return json.dumps({"tasks": tasks}), model
        if purpose == "answer":
            if "weak" in model:
                return "Buy more servers. That always fixes throughput.", model
            return ("The recent change is the first suspect. Measure throughput before and after it, and roll back "
                    "if the drop is confirmed."), model
        if purpose == "judge":
            task, weak = ctx["task"], "weak" in ctx.get("candidate", "")
            crit = []
            for c in task["rubric"]:
                met = (c["kind"] == "penalty") if weak else (c["kind"] == "required")
                crit.append({"id": c["id"], "met": met, "evidence": "Buy more servers" if weak and met else ""})
            return json.dumps({"criteria": crit, "failure_type": "flawed_logic" if weak else "none",
                               "feedback": "Jumps to a costly fix without diagnosis." if weak else "Solid."}), model
        if purpose == "report":
            lb = ctx["stats"]["leaderboard"]
            best = lb[0]["model"] if lb else "none"
            return json.dumps({"headline": f"{best} is the best choice for this domain (offline demo data).",
                               "models": [{"model": r["model"], "strengths": "-", "weaknesses": "-"} for r in lb],
                               "benchmark_quality": "Mock run: tasks are templates.",
                               "recommendation": "Run with a real provider to get meaningful results."}), model
        return "{}", model
