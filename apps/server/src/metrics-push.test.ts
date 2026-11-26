import { describe, expect, it } from 'vitest'
import { connectPglite, newId, withBypass, type CoreTables } from '@agfn/db'
import { checkPayload, pushMetrics, readFunnel, type MetricsPayload } from './metrics-push.ts'
import { loadConfig } from './config.ts'

async function world() {
  const h = await connectPglite<CoreTables>()
  const db = h.db as any
  const at = `${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`
  const ws = newId(), person = newId()
  await db.insertInto('workspaces').values({ id: ws, name: 'Secret Co', base_currency: 'USD', created_at: at }).execute()
  await db.insertInto('people').values({ id: person, auth_user_id: 'u-1', name: 'Pat Secret', email: 'pat.secret@example.com', created_at: at }).execute()
  await db.insertInto('memberships').values({ workspace_id: ws, person_id: person, role: 'owner', created_at: at }).execute().catch(() => undefined)
  await db.insertInto('connections').values({ id: newId(), workspace_id: ws, connector_key: 'plaid', display_name: 'Bank', status: 'active', secret_enc: null, config_json: '{}', cursor: null, last_sync_at: null, last_success_at: null, last_error: null, created_by: person, created_at: at }).execute()
  return { h, db }
}

describe('metrics push', () => {
  it('sends the funnel counts, and nothing that names a person or workspace', async () => {
    const { h, db } = await world()
    try {
      const sent: Array<{ url: string; init: RequestInit }> = []
      const fake = (async (url: string, init: RequestInit) => (sent.push({ url, init }), new Response('{}', { status: 200 }))) as unknown as typeof fetch
      const r = await withBypass('test', () => pushMetrics({ db, url: 'https://dash.example/api/aggregate/push', token: 'tok-123', fetch: fake }))
      expect(r.totals).toBeGreaterThan(0)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.init.method).toBe('POST')
      expect((sent[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok-123')
      const body = String(sent[0]!.init.body)
      const p = JSON.parse(body) as MetricsPayload
      expect(p.format).toBe('agfn-metrics')
      expect(p.totals.signups).toBe(1)
      expect(p.totals.activated).toBe(1)
      expect(p.daily.some(([, m, v]) => m === 'signups' && v === 1)).toBe(true)
      for (const s of ['pat.secret', 'Pat Secret', 'Secret Co', 'u-1']) expect(body).not.toContain(s)
    } finally {
      await h.close()
    }
  })

  it('fails the job on a refused push (so it retries and alerts), without echoing the answer', async () => {
    const { h, db } = await world()
    try {
      const fake = (async () => new Response('token=nope', { status: 401 })) as unknown as typeof fetch
      await expect(withBypass('test', () => pushMetrics({ db, url: 'https://dash.example/x', token: 't', fetch: fake }))).rejects.toThrow(/answered 401$/)
    } finally {
      await h.close()
    }
  })

  it('counts a redirect (a login page in front of the path) as a failure, and never follows it', async () => {
    const { h, db } = await world()
    try {
      let redirect: RequestRedirect | undefined
      const fake = (async (_u: unknown, init?: RequestInit) => {
        redirect = init?.redirect
        return new Response(null, { status: 302, headers: { location: 'https://login.example/' } })
      }) as unknown as typeof fetch
      await expect(withBypass('test', () => pushMetrics({ db, url: 'https://dash.example/x', token: 't', fetch: fake }))).rejects.toThrow(/answered 302$/)
      expect(redirect).toBe('manual')
    } finally {
      await h.close()
    }
  })

  it('refuses anything that is not a count', () => {
    const ok: MetricsPayload = { format: 'agfn-metrics', version: 1, at: 'x', daily: [['2026-11-10', 'signups', 2]], totals: { signups: 2 } }
    expect(() => checkPayload(ok)).not.toThrow()
    expect(() => checkPayload({ ...ok, daily: [['2026-11-10', 'pat@example.com', 1]] })).toThrow(/bad metric name/)
    expect(() => checkPayload({ ...ok, totals: { signups: Number.NaN } })).toThrow()
    expect(() => checkPayload({ ...ok, daily: [['soon', 'signups', 1]] })).toThrow()
  })

  it('reads the same numbers the dashboard reads today', async () => {
    const { h, db } = await world()
    try {
      const p = await withBypass('test', () => readFunnel(db))
      expect(Object.keys(p.totals).sort()).toEqual(expect.arrayContaining(['activated', 'ai_connected', 'paid', 'signups', 'weekly_active']))
    } finally {
      await h.close()
    }
  })

  it('is on only with an https URL and a token', () => {
    const base = { AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:' }
    expect(loadConfig({ ...base, AGFN_METRICS_PUSH_URL: 'https://d.example/p', AGFN_METRICS_PUSH_TOKEN: 't' }).metricsPush).toEqual({ url: 'https://d.example/p', token: 't' })
    expect(loadConfig({ ...base, AGFN_METRICS_PUSH_URL: 'http://d.example/p', AGFN_METRICS_PUSH_TOKEN: 't' }).metricsPush).toBeUndefined()
    expect(loadConfig({ ...base, AGFN_METRICS_PUSH_URL: 'https://d.example/p' }).metricsPush).toBeUndefined()
  })
})
