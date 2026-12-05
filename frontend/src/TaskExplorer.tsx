import { useState } from 'react'
import { api, shortModel, type Answer, type Run, type Task } from './api'
import { modelColor } from './Charts'

const WEAKNESS: Record<string, string> = {
  none: 'No major issue', factual_error: 'Factual error', flawed_logic: 'Flawed logic', incomplete: 'Incomplete',
  overconfident: 'Overconfident', off_topic: 'Off topic', no_answer: 'No answer',
}

export function TaskExplorer({ run, onGraded }: { run: Run; onGraded: () => void }) {
  const [open, setOpen] = useState<number | null>(run.tasks[0]?.id ?? null)
  const models = run.config.candidates
  return (
    <section className="block tasks-block">
      <div className="block-head">
        <h2>Tasks, answers and grades</h2>
        <p className="muted small">Each task as the Designer wrote it, every model's answer, and the Judge's verdict on each rubric point.</p>
      </div>
      <ol className="tasks">
        {run.tasks.map((t) => {
          const ans = run.answers.filter((a) => a.task_id === t.id)
          const isOpen = open === t.id
          return (
            <li key={t.id} className={`task ${isOpen ? 'open' : ''} ${t.review?.excluded ? 'excluded' : ''}`}>
              <button className="task-row" onClick={() => setOpen(isOpen ? null : t.id)} aria-expanded={isOpen}>
                <span className="task-n">{t.idx + 1}</span>
                <span className="task-title">
                  {t.title}
                  {t.review?.excluded && <span className="tag warn">Excluded</span>}
                </span>
                <span className="task-meta">
                  <span className="tag">{t.skill}</span>
                  <span className={`tag ${t.difficulty}`}>{t.difficulty}</span>
                </span>
                <span className="task-scores">
                  {models.map((m, i) => {
                    const a = ans.find((x) => x.model === m)
                    const s = a && a.score !== null && a.max_score ? Math.round((100 * a.score) / a.max_score) : null
                    return (
                      <span key={m} className="mini" title={`${shortModel(m)}: ${s === null ? 'not graded yet' : `${s}%`}`}
                        style={{ '--c': modelColor(i), '--v': `${s ?? 0}%` } as React.CSSProperties}>
                        <span className="mini-bar" aria-hidden="true" />
                        <span className="mini-n">{s === null ? '–' : s}</span>
                      </span>
                    )
                  })}
                </span>
              </button>
              {isOpen && <TaskDetail task={t} answers={ans} models={models} onGraded={onGraded} live={!['done', 'failed'].includes(run.status)} />}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function TaskDetail({ task, answers, models, onGraded, live }: { task: Task; answers: Answer[]; models: string[]; onGraded: () => void; live: boolean }) {
  const [tab, setTab] = useState(models[0])
  const [note, setNote] = useState(task.review?.note ?? '')
  const [err, setErr] = useState('')
  const review = async (excluded: boolean) => {
    setErr('')
    try { await api.review(task.id, excluded, note.trim()); onGraded() } catch (e) { setErr((e as Error).message) }
  }
  const a = answers.find((x) => x.model === tab)
  return (
    <div className="task-detail">
      <div className="qa">
        <div>
          <h3 className="lbl">Question</h3>
          <p className="pre">{task.prompt}</p>
        </div>
        <div className="key">
          <h3 className="lbl">Answer key <span className="hint">only the Judge sees it</span></h3>
          <p className="pre">{task.reference_answer}</p>
        </div>
      </div>
      {!live && (
        <div className="review">
          <label htmlFor={`note-${task.id}`} className="hint">Your review of this task</label>
          <input id={`note-${task.id}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500}
            placeholder="For example: the answer key miscounts the crane-hours" />
          {task.review?.excluded
            ? <button className="ghost-btn" onClick={() => review(false)}>Count it again</button>
            : <button className="ghost-btn" onClick={() => review(true)}>Exclude from scores</button>}
          {err && <span className="alert small">{err}</span>}
        </div>
      )}
      <div className="tabs" role="tablist" aria-label="Model answers">
        {models.map((m, i) => (
          <button key={m} role="tab" aria-selected={tab === m} className={tab === m ? 'on' : ''} onClick={() => setTab(m)}
            style={{ '--c': modelColor(i) } as React.CSSProperties}>
            <i aria-hidden="true" />{shortModel(m)}
          </button>
        ))}
      </div>
      {!a ? <p className="muted">This model has not answered yet.</p> : <AnswerPanel key={a.id} task={task} a={a} onGraded={onGraded} />}
    </div>
  )
}

function AnswerPanel({ task, a, onGraded }: { task: Task; a: Answer; onGraded: () => void }) {
  const [grading, setGrading] = useState(false)
  const [mine, setMine] = useState<Record<number, boolean>>(() =>
    Object.fromEntries((a.human?.criteria ?? a.verdict?.criteria ?? []).map((c) => [c.id, c.met])))
  const [err, setErr] = useState('')
  const verdict = Object.fromEntries((a.verdict?.criteria ?? []).map((c) => [c.id, c]))
  const human = a.human ? Object.fromEntries(a.human.criteria.map((c) => [c.id, c.met])) : null

  const save = async (clear = false) => {
    setErr('')
    try {
      await api.grade(a.id, clear ? null : task.rubric.map((c) => ({ id: c.id, met: !!mine[c.id] })))
      setGrading(false)
      onGraded()
    } catch (e) {
      setErr((e as Error).message)
    }
  }

  return (
    <div className="answer">
      <div>
        <h3 className="lbl">Answer {a.latency_ms !== null && !a.error && <span className="hint">{(a.latency_ms / 1000).toFixed(1)} s</span>}</h3>
        {a.error && <div className="alert small">{a.score === null && !a.answer ? 'Not graded: the model could not be reached. ' : ''}{a.error}</div>}
        <p className="pre answer-text">{a.answer ? <Bold text={a.answer} /> : 'No answer.'}</p>
      </div>
      <div>
        <h3 className="lbl">
          Judge's grade
          {a.score !== null && <span className="score">{a.score}<small>/{a.max_score}</small></span>}
          {a.verdict && <span className="tag">{WEAKNESS[a.verdict.failure_type] ?? a.verdict.failure_type}</span>}
        </h3>
        <ul className="rubric">
          {task.rubric.map((c) => {
            const v = verdict[c.id]
            const good = v ? (c.kind === 'required' ? v.met : !v.met) : null
            return (
              <li key={c.id} className={good === null ? '' : good ? 'good' : 'bad'}>
                <span className="mark" role="img" aria-label={good === null ? 'not graded' : good ? 'passed' : 'failed'}>
                  {good === null ? '' : good ? '✓' : '✕'}
                </span>
                <div>
                  <span className="crit">{c.kind === 'penalty' ? 'Mistake to avoid: ' : ''}{c.criterion}</span>
                  <span className="pts">
                    {c.kind === 'penalty' ? `−${c.points}` : `+${c.points}`}
                    {c.kind === 'penalty' && v ? (v.met ? ', made' : ', avoided') : ''}
                  </span>
                  {v?.evidence && <q className="evidence">{v.evidence}</q>}
                  {human && v && human[c.id] !== v.met && <span className="tag warn">You disagree</span>}
                  {grading && (
                    <label className="mine">
                      <input type="checkbox" checked={!!mine[c.id]} onChange={(e) => setMine({ ...mine, [c.id]: e.target.checked })} />
                      {c.kind === 'penalty' ? 'The answer makes this mistake' : 'The answer covers this'}
                    </label>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
        {a.verdict?.feedback && <blockquote className="feedback">{a.verdict.feedback}</blockquote>}
        {a.verdict && (
          <div className="row-actions">
            {grading ? (
              <>
                <button className="ion-btn" onClick={() => save()}>Save my grade</button>
                <button className="ghost-btn" onClick={() => setGrading(false)}>Cancel</button>
              </>
            ) : (
              <>
                <button className="ghost-btn" onClick={() => setGrading(true)}>{a.human ? 'Edit my grade' : 'Grade it yourself'}</button>
                {a.human && <button className="ghost-btn" onClick={() => save(true)}>Remove my grade</button>}
              </>
            )}
          </div>
        )}
        {err && <div className="alert small">{err}</div>}
      </div>
    </div>
  )
}

// Models answer in Markdown; render only **bold** (and drop stray heading marks) so the text stays readable.
function Bold({ text }: { text: string }) {
  const clean = text.replace(/^#{1,6}\s+/gm, '')
  return <>{clean.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))}</>
}
