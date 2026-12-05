import { useEffect, useRef, useState } from 'react'
import { api, shortModel, type Health } from './api'
import { modelColor } from './Charts'
import { Circuit } from './Circuit'

const EXAMPLES = [
  'Port container terminal operations',
  'SQL query performance tuning',
  'Machine learning model debugging',
  'Supply chain inventory planning',
  'Network incident diagnosis',
]

export function NewRun({ health, busy, onStarted }: { health: Health | null; busy: boolean; onStarted: (id: string) => void }) {
  const [domain, setDomain] = useState('')
  const [n, setN] = useState(6)
  const [notes, setNotes] = useState('')
  const [cands, setCands] = useState<string[]>([])
  const [err, setErr] = useState('')
  const [sending, setSending] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)

  useEffect(() => { if (health) setCands(health.candidates) }, [health])
  useEffect(() => { field.current?.focus() }, [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr('')
    setSending(true)
    try {
      const { id } = await api.start(domain.trim(), n, notes.trim(), cands)
      onStarted(id)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setSending(false)
    }
  }

  const max = Math.min(health?.max_tasks ?? 12, 12)
  const ready = !sending && !busy && cands.length > 0 && domain.trim().length >= 3
  return (
    <form className="forge" onSubmit={submit}>
      <label className="prompt" htmlFor="domain">
        <span className="prompt-lead">Test AI models on</span>
        <textarea id="domain" ref={field} className="prompt-input" rows={1} value={domain} maxLength={200}
          placeholder="your domain" spellCheck={false}
          onChange={(e) => setDomain(e.target.value.replace(/\n/g, ''))}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (ready) e.currentTarget.form?.requestSubmit() } }} />
      </label>
      <div className="examples" aria-label="Example domains">
        {EXAMPLES.map((x) => (
          <button type="button" key={x} className={`example ${domain === x ? 'on' : ''}`} onClick={() => setDomain(x)}>{x}</button>
        ))}
      </div>

      <div className="settings">
        <div className="setting">
          <label htmlFor="ntasks">Tasks in the exam</label>
          <div className="range-row">
            <input id="ntasks" type="range" min={2} max={max} value={n} onChange={(e) => setN(+e.target.value)} />
            <output htmlFor="ntasks" className="range-val">{n}</output>
          </div>
          <span className="hint">About {Math.round(n * 0.6 + 1)} minutes on the free model tier</span>
        </div>
        <fieldset className="setting">
          <legend>Models under test</legend>
          <div className="model-picks">
            {health?.candidates.map((m, i) => (
              <label key={m} className="pick">
                <input type="checkbox" checked={cands.includes(m)}
                  onChange={(e) => setCands(e.target.checked ? [...cands, m] : cands.filter((c) => c !== m))} />
                <i style={{ background: modelColor(i) }} aria-hidden="true" />
                {shortModel(m)}
              </label>
            ))}
          </div>
          {health && <span className="hint">Graded by {shortModel(health.judge)}, which is never one of them</span>}
        </fieldset>
        <div className="setting wide">
          <label htmlFor="notes">Instructions for the Designer <span className="hint">optional</span></label>
          <input id="notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500}
            placeholder="For example: focus on reefer containers and crane scheduling, with calculations" />
        </div>
      </div>

      {err && <div className="alert">{err}</div>}
      <div className="launch">
        <button className="ion-btn big" disabled={!ready}>
          {busy ? 'Another run is in progress' : sending ? 'Starting' : 'Build the exam and run it'}
        </button>
        {busy && <span className="hint">The free model quota allows one run at a time.</span>}
      </div>

      <section className="explain" aria-label="How a run works">
        <Circuit status={null} />
        <p className="explain-foot">
          Then you stay in charge: exclude a task whose answer key is wrong, and grade answers yourself to see how far
          the Judge can be trusted.
        </p>
      </section>
    </form>
  )
}
