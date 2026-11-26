// The operator's dashboard shows the funnel from the agent_metrics views (migration 0900,
// last redefined in 0906). Rather than the dashboard reaching into the database (Hyperdrive, login agent_metrics_reader),
// the server pushes the same numbers out: hourly, one JSON, to the dashboard's push endpoint, with a token that can only
// write this one record. Nothing outside the host connects to the database, so on AWS it stays private.
//
// What leaves: per-day and total counts of fixed metric names (signups, activated, ai_connected, active_people, …).
// No emails, names, ids or anything else about a person or workspace; the payload is checked before it's sent.
import { sql, type Kysely } from 'kysely'

export const METRICS_PUSH_JOB = 'metrics.push'
export const METRICS_PUSH_EVERY_MS = 3600_000
const DAYS = 400
const METRIC = /^[a-z_]{1,40}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/

export interface MetricsPayload {
  format: 'agfn-metrics'
  version: 1
  at: string
  daily: Array<[string, string, number]>
  totals: Record<string, number>
}

/** The funnel as the dashboard reads it today: the last 400 days and the totals. Run under withBypass (the views read RLS tables). */
export async function readFunnel(db: Kysely<any>, now: Date = new Date()): Promise<MetricsPayload> {
  const [daily, totals] = await Promise.all([
    sql<{ d: string; m: string; v: number }>`select to_char(day, 'YYYY-MM-DD') as d, metric as m, value::float8 as v from agent_metrics.daily where day > current_date - ${DAYS}::int order by day, metric`.execute(db),
    sql<{ m: string; v: number }>`select metric as m, value::float8 as v from agent_metrics.totals order by metric`.execute(db),
  ])
  const payload: MetricsPayload = { format: 'agfn-metrics', version: 1, at: now.toISOString(), daily: daily.rows.map((r) => [r.d, r.m, Number(r.v)]), totals: Object.fromEntries(totals.rows.map((r) => [r.m, Number(r.v)])) }
  checkPayload(payload)
  return payload
}

/** Counts only: fixed-shape metric names, ISO days, finite numbers. Anything else is refused, never sent. */
export function checkPayload(p: MetricsPayload): void {
  for (const [d, m, v] of p.daily) if (!DAY.test(d) || !METRIC.test(m) || !Number.isFinite(v)) throw new Error(`metrics push: refused a daily row that isn't a count (${METRIC.test(m) ? m : 'bad metric name'})`)
  for (const [m, v] of Object.entries(p.totals)) if (!METRIC.test(m) || !Number.isFinite(v)) throw new Error('metrics push: refused a total that isn\'t a count')
}

export async function pushMetrics(deps: { db: Kysely<any>; url: string; token: string; fetch?: typeof fetch; now?: Date }): Promise<{ daily: number; totals: number }> {
  const payload = await readFunnel(deps.db, deps.now)
  const res = await (deps.fetch ?? fetch)(deps.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.token}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
    // Never follow a redirect: a login page in front of the path (Cloudflare Access answers 302) would turn the POST
    // into a GET that answers 200, and the push would be logged as done although nothing arrived.
    redirect: 'manual',
  })
  // The response body is the dashboard's; only the status is used (never logged, never echoed).
  if (!res.ok) throw new Error(`metrics push: the dashboard answered ${res.status}`)
  return { daily: payload.daily.length, totals: Object.keys(payload.totals).length }
}
