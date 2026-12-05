import { useState } from 'react'
import { shortModel, type Stats } from './api'

// Validated with the dataviz palette checker on the #0f1730 surface (all pairs, normal and colour-blind vision):
// violet, orange, aqua. Fixed order by the model's position in the run, never by rank.
const SERIES = ['#9887ef', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23']
export const modelColor = (i: number) => SERIES[i] ?? '#8f9bc4'

// Sequential ramp for scores: dark (near the surface) = low, light = high.
const SEQ = ['#16245a', '#1a2f74', '#1d3b8f', '#2148a8', '#2a58c2', '#3a6dd6', '#5585e3', '#729ced', '#93b5f4', '#b6cdf9']
const seq = (pct: number) => SEQ[Math.min(SEQ.length - 1, Math.floor(pct / 10))]
const TICKS = [0, 25, 50, 75, 100]

export function Leaderboard({ stats, models }: { stats: Stats; models: string[] }) {
  const [hover, setHover] = useState<string | null>(null)
  return (
    <div className="readout" role="table" aria-label="Leaderboard: mean rubric score per model">
      <div className="readout-scale" aria-hidden="true">
        {TICKS.map((t) => <span key={t} style={{ left: `${t}%` }}>{t}</span>)}
      </div>
      {stats.leaderboard.map((r, rank) => {
        const i = models.indexOf(r.model)
        const v = r.score_pct ?? 0
        return (
          <div key={r.model} className="ro-row" role="row" style={{ '--c': modelColor(i), '--v': `${v}%` } as React.CSSProperties}
            onMouseEnter={() => setHover(r.model)} onMouseLeave={() => setHover(null)}>
            <span className="ro-rank" role="cell">{rank + 1}</span>
            <span className="ro-name" role="cell">{shortModel(r.model)}</span>
            <span className="ro-track" role="cell">
              {TICKS.map((t) => <span key={t} className="ro-tick" style={{ left: `${t}%` }} aria-hidden="true" />)}
              <span className="ro-beam" aria-hidden="true"><span className="ro-spark" /></span>
            </span>
            <span className="ro-val" role="cell">{r.score_pct === null ? '–' : r.score_pct.toFixed(1)}<small>%</small></span>
            {r.not_graded > 0 && (
              <span className="ro-note">{r.not_graded} answer{r.not_graded > 1 ? 's' : ''} not graded: the model could not be reached</span>
            )}
            {hover === r.model && (
              <span className="tip" role="tooltip">
                {r.graded} answers graded, {Object.entries(r.by_difficulty).map(([d, p]) => `${d} ${p}%`).join(', ')}
                {r.avg_latency_ms ? `, ${(r.avg_latency_ms / 1000).toFixed(1)} s per answer including quota waits` : ''}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function SkillMatrix({ stats, models }: { stats: Stats; models: string[] }) {
  const skills = [...new Set(stats.leaderboard.flatMap((r) => Object.keys(r.by_skill)))].sort()
  const byModel = Object.fromEntries(stats.leaderboard.map((r) => [r.model, r]))
  return (
    <table className="grid-table heat">
      <thead>
        <tr><th scope="col">Skill</th>{models.map((m, i) => (
          <th scope="col" key={m}><i style={{ background: modelColor(i) }} aria-hidden="true" />{shortModel(m)}</th>
        ))}</tr>
      </thead>
      <tbody>
        {skills.map((s) => (
          <tr key={s}>
            <th scope="row">{s}</th>
            {models.map((m) => {
              const v = byModel[m]?.by_skill[s]
              return (
                <td key={m} title={v === undefined ? 'No graded task' : `${shortModel(m)}, ${s}: ${v}%`}
                  style={v === undefined ? undefined : { background: seq(v), color: v >= 70 ? '#0a1124' : '#e8eeff' }}>
                  {v === undefined ? '–' : `${Math.round(v)}%`}
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const FAILURE_LABELS: Record<string, string> = {
  none: 'No major issue', factual_error: 'Factual error', flawed_logic: 'Flawed logic', incomplete: 'Incomplete',
  overconfident: 'Overconfident', off_topic: 'Off topic', no_answer: 'No answer',
}

export function FailureTable({ stats, models }: { stats: Stats; models: string[] }) {
  const byModel = Object.fromEntries(stats.leaderboard.map((r) => [r.model, r]))
  const types = Object.keys(FAILURE_LABELS).filter((t) => models.some((m) => byModel[m]?.failures[t]))
  const max = Math.max(1, ...types.flatMap((t) => models.map((m) => byModel[m]?.failures[t] ?? 0)))
  return (
    <table className="grid-table counts">
      <thead>
        <tr><th scope="col">Weakness</th>{models.map((m, i) => (
          <th scope="col" key={m}><i style={{ background: modelColor(i) }} aria-hidden="true" />{shortModel(m)}</th>
        ))}</tr>
      </thead>
      <tbody>
        {types.map((t) => (
          <tr key={t}>
            <th scope="row">{FAILURE_LABELS[t]}</th>
            {models.map((m, i) => {
              const n = byModel[m]?.failures[t] ?? 0
              return (
                <td key={m}>
                  <span className="count-bar" style={{ width: `${(n / max) * 100}%`, background: modelColor(i) }} aria-hidden="true" />
                  <span className="count-n">{n}</span>
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
