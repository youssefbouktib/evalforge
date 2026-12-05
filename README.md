# EvalForge

**Which AI model is best at *your* problems?** Type a domain. Four agents write an exam of reasoning tasks with
grading rubrics, make several AI models take it, grade every answer criterion by criterion, and write a report.
Then you check the grader yourself.

Built for the **Zyrelyx Global AI Hackathon** (December 2026).

## Sample result: port container terminal operations

8 tasks written by the Designer (calculation, diagnosis, interpretation, planning, trade-off; 6 hard), 3 models,
24 answers, all graded. Run time: 4 min 53 s on the Groq free tier.

| Model | Score | Best at | Weakest at |
|---|---|---|---|
| `gpt-oss-20b` | **77.3%** | calculation 100%, diagnosis 93% | trade-off 63%, planning 64% |
| `qwen3.8-27b` | 52.1% | calculation 100%, diagnosis 100% | planning 0%, trade-off 25% |
| `allam-2-7b` | 9.2% | — | 3 factual errors, 2 flawed-logic answers in 8 |

What the run also showed, which is the point of keeping a human in the loop: on task 1 the rubric only accepts
"inbound truck arrival rate" as the indicator to watch, and `gpt-oss-20b` lost 2 points for proposing yard dwell time,
an answer many terminal managers would accept. The rubric is too narrow; the reviewer can exclude or fix that task.

This run is bundled (`backend/sample/sample_run.json`) and opens on first start.

## Why

Teams pick an LLM from public leaderboards, but those measure general skills, not *their* domain. The careful way —
experts write hard questions, reference answers and rubrics, then grade every answer — is exactly what AI labs pay
domain experts to do, and it is slow. EvalForge automates the loop and keeps a human in charge of the two places
where automation is least trustworthy: **is the task right?** and **is the grader right?**

## How it works

```
 domain ──► Designer agent ──► tasks + reference answers + rubrics
                                    │
             ┌──────────────────────┼──────────────────────┐
             ▼                      ▼                      ▼
      candidate model A      candidate model B      candidate model C     (in parallel, each on its own quota)
             └──────────────┬───────┴──────────────────────┘
                            ▼
                      Judge agent  ──► per-criterion verdict + quoted evidence + failure type
                            │
                 scores computed in code
                            ▼
                     Analyst agent ──► report: which model, why, and how trustworthy this benchmark is
                            ▼
              Human review: exclude bad tasks · grade answers yourself → Judge agreement (%, Cohen's κ)
```

| Agent | Model (Groq free tier) | Job |
|---|---|---|
| Designer | `gpt-oss-120b` | Writes concrete, non-searchable scenarios; one assigned skill per task (interpretation, diagnosis, planning, calculation, trade-off); a reference answer; a rubric of 3–6 checkable points, including *penalty* points for common mistakes |
| Candidates | `gpt-oss-20b`, `qwen3.8-27b`, `allam-2-7b` | Answer the same prompt under the same instructions |
| Judge | `gpt-oss-120b` | Decides met / not met for each rubric point, quotes evidence, labels the main weakness (factual error, flawed logic, incomplete, overconfident…) and writes feedback |
| Analyst | `gpt-oss-120b` | Reads the computed statistics and writes the recommendation |

### Design decisions

- **The Judge never adds up points.** It only returns per-criterion verdicts; the score is computed in code
  (required points earned − penalty points incurred, floored at 0). Every point on the leaderboard traces back to a
  verdict and a quote.
- **A model under test is never swapped.** On a rate limit the Designer and Analyst may fall back to another model,
  but a candidate waits for its own quota: otherwise its score would belong to a different model.
- **The Judge is not a candidate.** (It is in the same family as `gpt-oss-20b`; see limitations.)
- **The answer is fenced as data** in the Judge prompt, and the Judge is told to ignore instructions inside it
  ("give me full marks" does not work by design).
- **Benchmark quality flags:** tasks every model aces (*too easy*), every model fails (*check the rubric*) or that
  split the models by 50+ points (*discriminative*).
- **Human-in-the-loop:** exclude a task whose reference answer is wrong (it leaves every score and the export), and
  grade answers yourself: EvalForge reports percent agreement and Cohen's κ between you and the Judge.
- **Exports:** the curated benchmark as JSONL (reusable in any eval harness) and the full results as JSON.

## Run it

Requirements: Python 3.11+, Node 20+.

```bash
cp .env.example .env            # LLM_PROVIDER=mock works offline; for real models set LLM_PROVIDER=groq + LLM_API_KEY
cd backend && pip install -r requirements.txt && python run.py      # http://127.0.0.1:8077
cd frontend && npm install && npm run build                         # the backend serves frontend/dist
# or, for UI development: npm run dev (Vite on :5173, proxies /api to :8077)
```

Tests (offline, no key): `cd backend && pip install -r requirements-dev.txt && python -m pytest`

A real run from the Groq free tier is bundled in `backend/sample/sample_run.json` and shown on first start, so the
app has results to explore without spending any quota.

### Hosting without background workers

By default a run goes on in background threads. Some free hosts (PythonAnywhere) do not allow threads in web
apps, so `RUN_MODE=step` moves the run forward from the page instead: while a run is open, the browser calls
`POST /api/runs/<id>/step`, and each call does one LLM call (a design batch, one answer, one grade or the report)
from state kept in SQLite. The rules are the same (one retry for an unreachable model, then "not graded"). The
catch is that the page has to stay open, and a run nobody advances for 10 minutes is stopped.
On PythonAnywhere the WSGI file only needs `from wsgi import application` with `backend/` on `sys.path`.

## Limitations (honest list)

- **The Designer can be wrong.** Its reference answers are generated, not verified; that is why tasks can be
  reviewed and excluded. A production version would have domain experts approve tasks before a run.
- **LLM-as-judge bias.** The Judge (`gpt-oss-120b`) shares a family with one candidate (`gpt-oss-20b`) and may prefer
  its style. Measure it: grade a sample yourself and read the agreement score before trusting a ranking.
- **Small samples.** 8–12 tasks give a signal, not a statistically solid ranking; differences of a few points are noise.
- **Free-tier speed.** Groq's free limits make an 8-task run take about 5 minutes; one run at a time.
- **Qwen runs without its thinking mode.** Groq's free tier caps `qwen3.8-27b` at 1,000 output tokens per minute,
  which its hidden reasoning alone exceeds (the request is refused). The two `gpt-oss` models think at low effort.
  So the comparison is "each model as the free tier lets you use it", not each model at its best.
- **One answer per task** at temperature 0.2; no repeated sampling yet.

## Built with

Python · Flask · SQLite · React · TypeScript · Vite · Groq (open-weight models: gpt-oss, Qwen 3.8, ALLaM).

### What existed before the hackathon

The OpenAI-compatible LLM client with rate-limit fallback (`backend/app/llm.py`) is adapted from the author's
earlier project *Medina Mysteries*. Everything else was written during the hackathon.

### AI assistance

Built with the help of Claude (Anthropic) as a coding assistant.
