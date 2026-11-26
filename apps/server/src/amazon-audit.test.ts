// The Amazon access log (docs/security/amazon-audit.md; migration 0917): boot hands the connectors a sink that writes
// one row per access for the workspace it runs in; the retention job prunes at 13 months and nothing younger; a
// deleted workspace's rows stay (Amazon asks for 12 months); on Postgres the table refuses updates.
import { afterEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import { generateMasterKey, loadKeyRing } from '@agfn/security'
import { connectPglite, migrateToLatest, newId, withBypass, withWorkspace } from '@agfn/db'
import { MemoryFileStore } from '@agfn/files'
import { installedConnectorList } from '@agfn/connector-registry'
import { loadInstalledModules } from './modules.ts'
import { boot, type Booted } from './boot.ts'
import { loadConfig } from './config.ts'
import { deleteWorkspace } from './delete-workspace.ts'
import { amazonAuditSink, NO_WORKSPACE, pruneAmazonAudit, reviewAmazonAudit, type AmazonAuditSink, type AmazonAuditTable } from './amazon-audit.ts'

let booted: Booted | undefined
afterEach(async () => {
  await booted?.shutdown()
  booted = undefined
})

async function start() {
  let sink: AmazonAuditSink | undefined
  const config = { ...loadConfig({ AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: 'http://localhost:8787', WEB_DIST: '/nonexistent' }), runWorker: false }
  booted = await boot({ config, keys: loadKeyRing({ AGFN_MASTER_KEY: generateMasterKey() }), mailer: { send: async () => {} }, fileStore: new MemoryFileStore(), connectors: (ctx) => ((sink = ctx.amazonAudit), []) })
  const db = booted.services.db as unknown as Kysely<any>
  const ws = newId()
  await withBypass('test', () => db.insertInto('workspaces').values({ id: ws, name: 'Acme', base_currency: 'USD', created_at: new Date().toISOString() }).execute())
  const rows = () => withBypass('test', () => db.selectFrom('amazon_audit').selectAll().orderBy('at').execute()) as Promise<AmazonAuditTable[]>
  return { sink: sink!, db, ws, rows }
}
const row = (ws: string, at: string, over: Partial<AmazonAuditTable> = {}): AmazonAuditTable => ({ id: newId(), workspace_id: ws, at, event: 'call', operation: 'listFinancialEventGroups', status: 200, ...over })

describe('Amazon access log', () => {
  it('boot gives connectors the sink; a row per access, for the workspace it runs in, with only names and a status', async () => {
    const { sink, ws, rows } = await start()
    await withWorkspace(ws, () => sink({ event: 'token', operation: 'token.refresh', status: 200 }))
    await withWorkspace(ws, () => sink({ event: 'call', operation: 'listFinancialEventGroups', status: 403 }))
    await sink({ event: 'call', operation: 'https://x/?NextToken=secret', status: 1.5 })
    const r = await rows()
    expect(r.map((x) => [x.workspace_id, x.event, x.operation, x.status])).toEqual([
      [ws, 'token', 'token.refresh', 200],
      [ws, 'call', 'listFinancialEventGroups', 403],
      [NO_WORKSPACE, 'call', 'other', null],
    ])
    expect(Object.keys(r[0]!).sort()).toEqual(['at', 'event', 'id', 'operation', 'status', 'workspace_id'])
  })

  it('a failed write alerts the operator and never throws into the sync', async () => {
    const { db } = await start()
    const alerts: string[] = []
    await withBypass('test', () => db.schema.dropTable('amazon_audit').execute())
    await expect(amazonAuditSink(db, (m) => void alerts.push(m))({ event: 'connect', operation: 'connect', status: null })).resolves.toBeUndefined()
    expect(alerts).toEqual(['Amazon access log write failed'])
  })

  it('prunes past 13 months only; the review counts the window and lists every non-2xx call', async () => {
    const { db, ws, rows } = await start()
    const now = new Date('2026-11-13T12:00:00Z')
    await withBypass('test', () =>
      db
        .insertInto('amazon_audit')
        .values([
          row(ws, '2025-10-12T00:00:00Z'),
          row(ws, '2025-10-14T00:00:00Z'),
          row(ws, '2026-11-10T00:00:00Z'),
          row(ws, '2026-11-11T00:00:00Z', { status: 429 }),
          row(ws, '2026-11-12T00:00:00Z', { event: 'token', operation: 'token.refresh', status: null }),
          row(ws, '2026-11-12T01:00:00Z', { event: 'disconnect', operation: 'disconnect', status: null }),
        ])
        .execute(),
    )
    expect(await withBypass('test', () => pruneAmazonAudit(db, now))).toBe(1)
    expect((await rows()).map((r) => r.at)).not.toContain('2025-10-12T00:00:00Z')
    expect((await rows()).map((r) => r.at)).toContain('2025-10-14T00:00:00Z')
    const r = await withBypass('test', () => reviewAmazonAudit(db, { now, days: 14 }))
    expect(r.total).toBe(4)
    expect(r.unusual.map((u) => [u.operation, u.status])).toEqual([
      ['token.refresh', null],
      ['listFinancialEventGroups', 429],
    ])
  })

  it('deleting the workspace keeps its access log (Amazon asks for 12 months)', async () => {
    const { sink, ws, rows } = await start()
    await withWorkspace(ws, () => sink({ event: 'connect', operation: 'connect', status: null }))
    await withWorkspace(ws, () => deleteWorkspace({ db: booted!.services.db, files: booted!.services.files, sync: booted!.services.sync }, ws))
    expect((await rows()).map((r) => r.workspace_id)).toEqual([ws])
  })

  it('Postgres: append-only (no update; no delete younger than 13 months) and the prune still works', async () => {
    const h = await connectPglite<any>()
    try {
      await migrateToLatest(h.db)
      const young = row('w1', new Date().toISOString())
      await h.db.insertInto('amazon_audit').values([young, row('w1', '2024-01-01T00:00:00Z')]).execute()
      await expect(h.db.updateTable('amazon_audit').set({ status: 500 }).where('id', '=', young.id).execute()).rejects.toThrow(/append-only/)
      await expect(h.db.deleteFrom('amazon_audit').where('id', '=', young.id).execute()).rejects.toThrow(/13 months/)
      expect(await pruneAmazonAudit(h.db)).toBe(1)
      expect((await h.db.selectFrom('amazon_audit').select('id').execute()).map((r: { id: string }) => r.id)).toEqual([young.id])
    } finally {
      await h.close()
    }
  })

  it('the installed Amazon connector reports through the sink boot hands it', async () => {
    const env = { AMAZON_SPAPI_APP_ID: 'amzn1.sellerapps.app.sample', AMAZON_SPAPI_CLIENT_ID: 'amzn1.application-oa2-client.sample', AMAZON_SPAPI_CLIENT_SECRET: 'sample', BASE_URL: 'https://app.example.com' }
    const got: unknown[] = []
    const amazonAudit = async (a: unknown) => void got.push(a)
    const mods = await loadInstalledModules(env, { registry: { installedConnectors: (e, svc) => installedConnectorList(e, svc as never).map((c) => c.factory) } })
    const factory = (mods.connectors as (ctx: { fileSource: never; amazonAudit: AmazonAuditSink }) => Array<(d: unknown) => { describe(): { key: string }; disconnect?: (c: unknown) => Promise<unknown> }>)({ fileSource: undefined as never, amazonAudit })
    const amazon = factory.map((f) => f({ raw: { put: async () => '' } })).find((c) => c.describe().key === 'amazon')!
    await amazon.disconnect!({})
    expect(got).toEqual([{ event: 'disconnect', operation: 'disconnect', status: null }])
  })
})
