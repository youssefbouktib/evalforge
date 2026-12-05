import { useCallback, useEffect, useState } from 'react'
import { api, shortModel, type Run } from './api'
import { Leaderboard, SkillMatrix, FailureTable, modelColor } from './Charts'
import { Circuit } from './Circuit'
import { TaskExplorer } from './TaskExplorer'

export function RunView({ id, onChanged, onDeleted }: { id: string; onChanged: () => void; onDeleted: () => void }) {
  const [run, setRun] = useState<Run | null>(null)
  const [err, setErr] = useState('')

  const load = useCallback(() => api.run(id).then(setRun).catch((e) => setErr(e.message)), [id])
  useEffect(() => { load() }, [load])

  const live = run && !['done', 'failed'].includes(run.status)
  useEffect(() => {
    if (!live) return
    // On hosts without background workers (RUN_MODE=step) each step request does the next piece of the run;
    // elsewhere it returns at once and this is a plain 2.5 s poll.
    let stop = false
    ;(async () => {
      while (!stop) {
        const r = await api.step(id).catch(() => ({ advanced: false }))
        if (stop) break
        await load(); onChanged()
        if (!r.advanced) await new Promise((ok) => setTimeout(ok, 2500))
      }
    })()
    return () => { stop = true }
  }, [live, id, load, onChanged])

  if (err) return <div className="alert">{err}</div>
  if (!run) return <p className="muted">Loading the run</p>

  const models = run.config.candidates
  const graded = run.answers.some((a) => a.score !== null)
  const frac = run.total ? run.done / run.total : 0
  const progress = run.status === 'done' ? 1
    : run.status === 'designing' ? 0.25 * frac
    : run.status === 'evaluating' ? 0.25 + 0.5 * frac
    : run.status === 'reporting' ? 0.85 : 0

  const del = async () => {
    try { await api.remove(run.id); onDeleted() } catch (e) { setErr((e as Error).message) }
  }

  return (
    <div className="run">
      <header className="run-head">
        <h1 className="run-title">{run.domain}</h1>
        <div className="run-sub">
          <span>{run.tasks.length} tasks</span>
          <span className="sep" aria-hidden="true" />
          <span className="legend">
            {models.map((m, i) => (
              <span key={m} className="legend-item"><i style={{ background: modelColor(i) }} />{shortModel(m)}</span>
            ))}
          </span>
          <span className="graded-by">graded by {shortModel(run.config.judge)}</span>
        </div>
        <div className="run-actions">
          <a className="ghost-btn" href={`/api/runs/${run.id}/export.jsonl`}>Download benchmark (JSONL)</a>
          <a className="ghost-btn" href={`/api/runs/${run.id}/results.json`}>Download results (JSON)</a>
          {!run.is_sample && !live && <button className="ghost-btn danger" onClick={del}>Delete run</button>}
        </div>
      </header>

      {(live || run.status === 'failed') && (
        <section className="block">
          <Circuit status={run.status} progress={progress}
            detail={`${run.stage_msg} (${run.done} of ${run.total} steps)`} />
          {run.status === 'failed' && <div className="alert">The run stopped: {run.error}</div>}
        </section>
      )}

      {run.report && (
        <section className="verdict" aria-label="Analyst report">
          <p className="verdict-line">{run.report.headline}</p>
          {run.report.models.length > 0 && (
            <div className="verdict-models">
              {run.report.models.map((m) => {
                const i = models.indexOf(m.model)
                return (
                  <div key={m.model} className="vm" style={{ '--c': modelColor(i) } as React.CSSProperties}>
                    <h3>{shortModel(m.model)}</h3>
                    <p><span className="vm-k">Strong</span>{m.strengths}</p>
                    <p><span className="vm-k">Weak</span>{m.weaknesses}</p>
                  </div>
                )
              })}
            </div>
          )}
          {run.report.recommendation && <p className="verdict-rec">{run.report.recommendation}</p>}
          {run.report.benchmark_quality && <p className="verdict-q">{run.report.benchmark_quality}</p>}
          {!run.is_sample && <RegenerateReport id={run.id} onDone={load} failed={!!run.report.error} />}
        </section>
      )}

      {graded && (
        <>
          <section className="block readout-block">
            <div className="block-head">
              <h2>Leaderboard</h2>
              <p className="muted small">
                Mean rubric score per task, added up in code from the Judge's verdicts on each point.
                {run.stats.n_excluded > 0 && <b> Tasks you excluded ({run.stats.n_excluded}) are left out.</b>}
              </p>
            </div>
            <Leaderboard stats={run.stats} models={models} />
          </section>

          <div className="split">
            <section className="block">
              <div className="block-head"><h2>Score by skill</h2></div>
              <SkillMatrix stats={run.stats} models={models} />
            </section>
            <section className="block">
              <div className="block-head">
                <h2>Main weakness per answer</h2>
                <p className="muted small">The Judge's label for what went wrong.</p>
              </div>
              <FailureTable stats={run.stats} models={models} />
            </section>
          </div>

          <div className="split">
            <Agreement run={run} />
            {run.stats.task_flags.length > 0 && (
              <section className="block">
                <div className="block-head">
                  <h2>Quality of the exam</h2>
                  <p className="muted small">Tasks that separate the models, and tasks that may be broken.</p>
                </div>
                <ul className="flags">
                  {run.stats.task_flags.map((f) => (
                    <li key={f.task_id} className={`flag ${f.flag}`}>
                      <span className="flag-kind">{FLAG[f.flag] ?? f.flag}</span>
                      <span className="flag-title">{f.title}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </>
      )}

      {run.tasks.length > 0 && <TaskExplorer run={run} onGraded={load} />}
    </div>
  )
}

const FLAG: Record<string, string> = {
  discriminative: 'Separates models',
  too_easy: 'Too easy',
  check_rubric: 'Check the rubric',
}

function Agreement({ run }: { run: Run }) {
  const a = run.stats.agreement
  return (
    <section className="block">
      <div className="block-head">
        <h2>Can you trust the Judge?</h2>
        <p className="muted small">Your grades compared with the Judge's, point by point.</p>
      </div>
      {a.percent === null ? (
        <p className="empty">Open an answer below and choose <b>Grade it yourself</b>. The agreement appears here.</p>
      ) : (
        <dl className="gauges">
          <div className="gauge">
            <dt>Agreement</dt>
            <dd className="num">{a.percent}<small>%</small></dd>
            <dd className="hint">of {a.criteria_compared} rubric points</dd>
          </div>
          <div className="gauge">
            <dt>Cohen's κ</dt>
            <dd className="num">{a.kappa}</dd>
            <dd className="hint">above 0.6 is substantial</dd>
          </div>
          <div className="gauge">
            <dt>Answers you graded</dt>
            <dd className="num">{a.answers_compared}</dd>
          </div>
        </dl>
      )}
    </section>
  )
}

function RegenerateReport({ id, onDone, failed }: { id: string; onDone: () => void; failed: boolean }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const go = async () => {
    setBusy(true); setErr('')
    try { await api.regenerateReport(id); onDone() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <div className="row-actions">
      <button className={failed ? 'ion-btn' : 'ghost-btn'} onClick={go} disabled={busy}>
        {busy ? 'The Analyst is writing' : failed ? 'Write the report again' : 'Rewrite the report after your review'}
      </button>
      {err && <span className="alert small">{err}</span>}
    </div>
  )
}
