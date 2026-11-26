// The RDS shape (docs/security/rls.md): the owner is nosuperuser nobypassrls, so under forced row-level security only the
// agfn.rls_bypass stamp (withBypass) lets cross-workspace work through. On Neon the owner also has BYPASSRLS, which would
// hide a path that forgot its bypass; here such a path reads zero rows. This runs the cross-workspace jobs the way the
// worker does (boot.ts `scoped`: every non-workspace job under withBypass) and checks each one sees and acts on every
// workspace's rows. Needs a real Postgres: AGFN_TEST_PG_RLS=1 and AGFN_TEST_PG_URL, a login like RDS's (CREATEDB, not a
// superuser, no BYPASSRLS). Skipped otherwise.
import { describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { withBypass, withWorkspace, workspaceTables } from '@agfn/db'
import { scoped } from '../boot.ts'
import { createBackup, readBackup, type BackupTarget } from '../backup.ts'
import { purgeRawPayloads } from '../retention.ts'
import { readFunnel } from '../metrics-push.ts'
import { startServer } from '../scenarios/harness.ts'
import { attackerWorld, victimWorld } from './world.ts'

const onRealPg = process.env.AGFN_TEST_PG_RLS === '1' && Boolean(process.env.AGFN_TEST_PG_URL)

function memoryTarget(): BackupTarget {
  const objects = new Map<string, Uint8Array>()
  return {
    put: async (k, b) => void objects.set(k, b),
    get: async (k) => objects.get(k) ?? null,
    delete: async (k) => void objects.delete(k),
    list: async (p) => [...objects.keys()].filter((k) => k.startsWith(p)).map((key) => ({ key, lastModified: new Date().toISOString() })),
  }
}

/** Run like the worker runs a cross-workspace job. */
const asJob = <T>(kind: string, fn: () => Promise<T>): Promise<T> => {
  let out: T
  const h = scoped({ [kind]: async () => void (out = await fn()) })[kind]!
  return Promise.resolve(h({ kind, payload: {}, workspace_id: null } as never, new AbortController().signal)).then(() => out)
}

describe.skipIf(!onRealPg)('RDS shape: an owner without BYPASSRLS', () => {
  it('cross-workspace jobs see and act on every workspace', async () => {
    const srv = await startServer()
    try {
      const db = srv.booted.services.db as any
      const role = await withBypass('test:role', () => sql<{ su: boolean; br: boolean; u: string }>`select rolsuper as su, rolbypassrls as br, current_user as u from pg_roles where rolname = current_user`.execute(db))
      expect(role.rows[0], 'the test login must be shaped like RDS: not a superuser, no BYPASSRLS').toMatchObject({ su: false, br: false })

      const v = await victimWorld(srv)
      await attackerWorld(srv)
      const wss = (await withBypass('test:read', () => db.selectFrom('workspaces').select('id').execute())) as Array<{ id: string }>
      const ids = wss.map((w) => w.id)
      expect(ids.length).toBeGreaterThanOrEqual(2)
      expect(ids).toContain(v.ws)

      // 1. Every workspace table: a bypass read sees exactly the rows of all workspaces together, and a read with no
      // context sees none (fail closed).
      const tables = await withBypass('test:read', () => workspaceTables(db))
      let seeded = 0
      for (const t of tables) {
        const all = Number((await withBypass('test:read', () => sql<{ n: number }>`select count(*)::int as n from ${sql.id(t)}`.execute(db))).rows[0]!.n)
        let sum = 0
        for (const ws of ids) sum += Number((await withWorkspace(ws, () => sql<{ n: number }>`select count(*)::int as n from ${sql.id(t)}`.execute(db))).rows[0]!.n)
        // Rows of no listed workspace (the usage instance row '_', for one) are visible to bypass only.
        const other = Number((await withBypass('test:read', () => sql<{ n: number }>`select count(*)::int as n from ${sql.id(t)} where workspace_id <> all(${ids})`.execute(db))).rows[0]!.n)
        expect(all, t).toBe(sum + other)
        const none = Number((await sql<{ n: number }>`select count(*)::int as n from ${sql.id(t)}`.execute(db)).rows[0]!.n)
        expect(none, `${t} with no context`).toBe(0)
        if (all > 0) seeded++
      }
      expect(seeded, 'the two worlds put rows in many workspace tables').toBeGreaterThan(5)
      const accountsBy = (await withBypass('test:read', () => sql<{ w: string }>`select distinct workspace_id as w from accounts`.execute(db))).rows.map((r) => r.w)
      expect(accountsBy.length, 'both workspaces have accounts').toBeGreaterThanOrEqual(2)

      // 2. backup.nightly: every row of every table, both workspaces.
      const target = memoryTarget()
      const b = await asJob('backup.nightly', () => createBackup({ db, kind: 'postgres', keys: srv.booted.services.keys, target }))
      const back = await readBackup(srv.booted.services.keys, target, b.key)
      const lines = back.body.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { t?: string; rows?: Array<{ workspace_id?: string }> })
      const accountRows = lines.filter((l) => l.t === 'accounts').flatMap((l) => l.rows ?? [])
      expect(new Set(accountRows.map((r) => r.workspace_id)).size, 'backup holds both workspaces').toBeGreaterThanOrEqual(2)
      const bypassRows = await withBypass('test:read', async () => {
        let n = 0
        for (const t of new Set(lines.filter((l) => l.t).map((l) => l.t!))) n += Number((await sql<{ n: number }>`select count(*)::int as n from ${sql.id(t)}`.execute(db)).rows[0]!.n)
        return n
      })
      expect(b.rows, 'backup row count = every row').toBe(bypassRows)

      // 3. retention.purge: raw payloads of disconnected connections, in every workspace.
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString()
      await withBypass('test:surgery', () => db.updateTable('connections').set({ status: 'disconnected', disconnected_at: old }).execute())
      const rawBefore = (await withBypass('test:read', () => sql<{ w: string }>`select distinct c.workspace_id as w from raw_records r join connections c on c.id = r.connection_id`.execute(db))).rows.length
      expect(rawBefore, 'raw payloads in both workspaces').toBeGreaterThanOrEqual(2)
      const p = await asJob('retention.purge', () => purgeRawPayloads(db))
      expect(p.connections).toBeGreaterThanOrEqual(2)
      expect(Number((await withBypass('test:read', () => sql<{ n: number }>`select count(*)::int as n from raw_records`.execute(db))).rows[0]!.n)).toBe(0)

      // 4. usage.rollup: one row per workspace (plus the instance row).
      const day = new Date().toISOString().slice(0, 10)
      const n = await asJob('usage.rollup', () => srv.booted.services.usage.rollup(day))
      expect(n).toBe(ids.length + 1)
      const daily = (await withBypass('test:read', () => sql<{ w: string }>`select workspace_id as w from usage_daily where day = ${day}`.execute(db))).rows.map((r) => r.w)
      for (const ws of ids) expect(daily, 'usage_daily row').toContain(ws)

      // 6 (here, before the prune). metrics.push: the funnel views read RLS tables (connections, activity_log…) as their
      // owner, so they too need the bypass. A real person (the worlds use reserved test domains, which the funnel skips)
      // with a connection in the victim's workspace must show up.
      const at = new Date().toISOString()
      const real = `p_${Date.now().toString(36)}`
      await withBypass('test:surgery', async () => {
        await db.insertInto('people').values({ id: real, auth_user_id: `u-${real}`, name: 'Real', email: `${real}@example.com`, created_at: at }).execute()
        await db.insertInto('connections').values({ id: `c_${real}`, workspace_id: v.ws, connector_key: 'plaid', display_name: 'Bank', status: 'active', secret_enc: null, config_json: '{}', cursor: null, last_sync_at: null, last_success_at: null, last_error: null, created_by: real, created_at: at }).execute()
      })
      const funnel = await asJob('metrics.push', () => readFunnel(db))
      expect(funnel.totals.signups, 'funnel signups through the bypass').toBeGreaterThanOrEqual(1)
      expect(funnel.totals.activated, 'funnel activated reads connections (RLS) through the bypass').toBeGreaterThanOrEqual(1)

      // 5. jobs.prune: finished jobs, whatever workspace they belong to.
      const done = async () => Number((await withBypass('test:read', () => sql<{ n: number }>`select count(*)::int as n from jobs where status = 'done'`.execute(db))).rows[0]!.n)
      for (const ws of ids) await withWorkspace(ws, () => srv.booted.services.queue.enqueue('test.finished', {}, { workspaceId: ws }))
      await withBypass('test:surgery', () => db.updateTable('jobs').set({ status: 'done' }).where('kind', '=', 'test.finished').execute())
      const doneBefore = await done()
      const doneBy = (await withBypass('test:read', () => sql<{ w: string }>`select distinct workspace_id as w from jobs where status = 'done'`.execute(db))).rows.map((r) => r.w)
      for (const ws of ids) expect(doneBy, 'a finished job in each workspace').toContain(ws)
      const pruned = await asJob('jobs.prune', () => srv.booted.services.queue.prune(new Date(Date.now() + 86_400_000)))
      expect(pruned).toBe(doneBefore)
      expect(await done()).toBe(0)
    } finally {
      await srv.close()
    }
  }, 120_000)
})
