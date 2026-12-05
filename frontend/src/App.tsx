import { useCallback, useEffect, useState } from 'react'
import { api, type Health, type RunSummary } from './api'
import { NewRun } from './NewRun'
import { RunView } from './RunView'

export default function App() {
  const [health, setHealth] = useState<Health | null>(null)
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selected, setSelected] = useState<string | null>(() => location.hash.slice(1) || null)
  const [err, setErr] = useState('')

  const refresh = useCallback(() => {
    api.runs().then(setRuns).catch((e) => setErr(String(e.message)))
  }, [])

  useEffect(() => {
    api.health().then(setHealth).catch(() => setErr('The EvalForge server is not reachable. Start it with: python backend/run.py'))
    refresh()
  }, [refresh])

  const active = runs.some((r) => !['done', 'failed'].includes(r.status))
  useEffect(() => {
    if (!active) return
    const t = setInterval(refresh, 3000)
    return () => clearInterval(t)
  }, [active, refresh])

  const select = (id: string | null) => {
    setSelected(id)
    history.replaceState(null, '', id ? `#${id}` : location.pathname)
    window.scrollTo({ top: 0 })
  }

  return (
    <div className="shell">
      <aside className="rail">
        <button className="brand" onClick={() => select(null)} aria-label="EvalForge, new benchmark">
          <Mark />
          <span className="brand-name">EvalForge</span>
        </button>
        <button className="ion-btn" onClick={() => select(null)} aria-current={selected === null ? 'page' : undefined}>
          New benchmark
        </button>
        <nav aria-label="Benchmark runs">
          <p className="rail-h">Runs</p>
          <ol className="log">
            {runs.map((r) => (
              <li key={r.id} className={`log-item ${r.status}`}>
                <button className={r.id === selected ? 'on' : ''} onClick={() => select(r.id)}>
                  <span className="log-domain">{r.domain}</span>
                  <span className="log-meta">
                    {r.is_sample ? 'Sample run' : r.status === 'done' ? `${r.n_tasks} tasks` : r.status === 'failed' ? 'Failed' : 'Running'}
                  </span>
                </button>
              </li>
            ))}
            {!runs.length && <li className="muted small">Your runs will appear here.</li>}
          </ol>
        </nav>
      </aside>
      <main className="stage">
        {err && <div className="alert">{err}</div>}
        {selected ? (
          <RunView key={selected} id={selected} onChanged={refresh} onDeleted={() => { select(null); refresh() }} />
        ) : (
          <NewRun health={health} busy={active} onStarted={(id) => { refresh(); select(id) }} />
        )}
      </main>
    </div>
  )
}

function Mark() {
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id="mk" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#3b5bff" />
          <stop offset="1" stopColor="#7ae7ff" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="14.5" fill="none" stroke="url(#mk)" strokeWidth="1.5" />
      <path d="M8 21 L13 14 L17 18 L24 9" fill="none" stroke="#e8eeff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24" cy="9" r="2.4" fill="#7ae7ff" />
    </svg>
  )
}
