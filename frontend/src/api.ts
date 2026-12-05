export type Criterion = { id: number; criterion: string; points: number; kind: 'required' | 'penalty' }
export type Task = {
  id: number; idx: number; title: string; skill: string; difficulty: string
  prompt: string; reference_answer: string; rubric: Criterion[]
  review?: { excluded: boolean; note: string } | null
}
export type Verdict = {
  criteria: { id: number; met: boolean; evidence: string }[]
  failure_type: string; feedback: string
}
export type Answer = {
  id: number; task_id: number; model: string; answer: string | null; latency_ms: number | null
  error: string | null; verdict: Verdict | null; judge_model: string | null
  score: number | null; max_score: number | null
  human: { criteria: { id: number; met: boolean }[] } | null
}
export type ModelStats = {
  model: string; score_pct: number | null; graded: number; errors: number; not_graded: number; avg_latency_ms: number | null
  by_skill: Record<string, number>; by_difficulty: Record<string, number>; failures: Record<string, number>
}
export type Stats = {
  leaderboard: ModelStats[]
  task_flags: { task_id: number; title: string; flag: string; why: string }[]
  agreement: { criteria_compared: number; answers_compared: number; percent: number | null; kappa: number | null }
  n_tasks: number; n_excluded: number; models: string[]
}
export type Config = { provider: string; designer: string; judge: string; analyst: string; candidates: string[] }
export type Report = {
  headline: string; models: { model: string; strengths: string; weaknesses: string }[]
  benchmark_quality: string; recommendation: string; model?: string; error?: string
}
export type RunSummary = {
  id: string; domain: string; status: string; n_tasks: number; done: number; total: number
  created_at: number; is_sample: boolean; config: Config
}
export type Run = RunSummary & {
  notes: string; stage_msg: string; error: string | null; report: Report | null; finished_at: number | null
  tasks: Task[]; answers: Answer[]; stats: Stats
}
export type Health = Config & { ok: boolean; max_tasks: number; step_mode: boolean }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...init })
  const body = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`)
  return body as T
}

export const api = {
  health: () => req<Health>('/api/health'),
  runs: () => req<RunSummary[]>('/api/runs'),
  run: (id: string) => req<Run>(`/api/runs/${id}`),
  start: (domain: string, n_tasks: number, notes: string, candidates: string[]) =>
    req<{ id: string }>('/api/runs', { method: 'POST', body: JSON.stringify({ domain, n_tasks, notes, candidates }) }),
  step: (id: string) => req<{ advanced: boolean }>(`/api/runs/${id}/step`, { method: 'POST' }),
  remove: (id: string) => req<{ ok: boolean }>(`/api/runs/${id}`, { method: 'DELETE' }),
  regenerateReport: (id: string) => req<Report>(`/api/runs/${id}/report`, { method: 'POST' }),
  review: (taskId: number, excluded: boolean, note: string) =>
    req<{ ok: boolean }>(`/api/tasks/${taskId}/review`, { method: 'PUT', body: JSON.stringify({ excluded, note }) }),
  grade: (answerId: number, criteria: { id: number; met: boolean }[] | null) =>
    req<{ ok: boolean }>(`/api/answers/${answerId}/human`, {
      method: 'PUT', body: JSON.stringify(criteria ? { criteria } : { clear: true }),
    }),
}

export const shortModel = (m: string) => m.split('/').pop() ?? m
