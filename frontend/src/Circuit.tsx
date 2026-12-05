// The four agents as one circuit. On a live run the current node pulses and the finished stretch of wire lights up.
const NODES = [
  { key: 'designing', name: 'Designer', job: 'writes the tasks, reference answers and rubrics' },
  { key: 'evaluating', name: 'Candidates', job: 'answer, each model on its own quota' },
  { key: 'judging', name: 'Judge', job: 'checks every rubric point and quotes evidence' },
  { key: 'reporting', name: 'Analyst', job: 'ranks the models and flags weak tasks' },
]

// Candidates and Judge work at the same time (stage "evaluating"), so both light up together.
function stateOf(i: number, status: string | null): 'done' | 'now' | 'next' | 'idle' {
  if (!status) return 'idle'
  if (status === 'done') return 'done'
  const order = { queued: -1, designing: 0, evaluating: 1, reporting: 3, failed: -1 } as Record<string, number>
  const at = order[status] ?? -1
  const pos = i === 2 ? 1 : i   // the Judge runs during "evaluating"
  if (pos < at) return 'done'
  if (pos === at) return 'now'
  return 'next'
}

export function Circuit({ status, progress, detail }: { status: string | null; progress?: number; detail?: string }) {
  const live = status !== null && !['done', 'failed'].includes(status)
  return (
    <div className={`circuit ${live ? 'live' : ''}`} role="list" aria-label="The four agents of a run">
      <div className="wire" aria-hidden="true">
        {progress !== undefined && <div className="wire-lit" style={{ width: `${Math.round(progress * 100)}%` }} />}
      </div>
      {NODES.map((n, i) => {
        const st = stateOf(i, status)
        return (
          <div key={n.key} className={`node ${st}`} role="listitem" aria-current={st === 'now' ? 'step' : undefined}>
            <span className="node-dot" aria-hidden="true"><span>{i + 1}</span></span>
            <span className="node-name">{n.name}</span>
            <span className="node-job">{n.job}</span>
          </div>
        )
      })}
      {live && detail && <p className="circuit-detail" aria-live="polite">{detail}</p>}
    </div>
  )
}
