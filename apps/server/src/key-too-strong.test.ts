// A pasted key that gains rights to trade or move money (Yisrael, 2026-11-13: read-only keys only, checked at connect
// and before every sync): the connector's re-check throws code 'key_too_strong', and the server disconnects the
// connection and deletes the stored key at once, keeping what it already brought in.
import { afterEach, describe, expect, it } from 'vitest'
import type { Connector, ConnectionRef, NormalizedEvent } from '@agfn/contracts'
import { ConnectorError, type ConnectorDeps } from '@agfn/connector-sdk'
import { generateMasterKey, loadKeyRing, seal } from '@agfn/security'
import { SECRET_PURPOSE } from '@agfn/sync'
import { MemoryFileStore } from '@agfn/files'
import { newId, withBypass, withWorkspace } from '@agfn/db'
import { boot, type Booted } from './boot.ts'
import { loadConfig } from './config.ts'
import { ledgerFor } from './modules.ts'

let booted: Booted | undefined
afterEach(() => booted?.shutdown())

let gained = false
const exchange = (deps: ConnectorDeps): Connector => ({
  describe: () => ({ key: 'exchange', name: 'Exchange', group: 'investments', provides: ['transactions'], freshness: 'hours', auth: 'api_key' }) as never,
  connect: async () => ({ secret: { apiKey: 'k' }, config: {} }),
  health: async () => ({ status: 'ok' }),
  sync: async (conn: ConnectionRef) => {
    if (gained) throw new ConnectorError('auth', 'This key can now trade.', { provider: 'exchange', code: 'key_too_strong', forUser: true })
    const acct = { type: 'account.upsert', externalId: 'usd', connectionId: conn.id, name: 'Exchange USD', accountType: 'depository', currency: 'USD' }
    return { events: [{ ...acct, rawRef: await deps.raw.put(conn.id, 'acct', 'usd', acct) }] as NormalizedEvent[], cursor: null, hasMore: false }
  },
})

describe('a key that gained write rights', () => {
  it('is disconnected and its stored key deleted; its data stays; the activity log says why', async () => {
    const config = { ...loadConfig({ AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: 'http://localhost:8787', WEB_DIST: '/nonexistent' }), runWorker: false }
    const keys = loadKeyRing({ AGFN_MASTER_KEY: generateMasterKey() })
    booted = await boot({ config, keys, mailer: { send: async () => {} }, connectors: [exchange as never], fileStore: new MemoryFileStore(), ledger: (h) => ledgerFor(h.db) })
    const s = booted.services
    const db = s.db
    const ws = newId()
    const id = newId()
    const at = new Date().toISOString()
    await withBypass('t', async () => {
      await db.insertInto('workspaces').values({ id: ws, name: 'Acme', base_currency: 'USD', created_at: at }).execute()
      await db.insertInto('connections').values({ id, workspace_id: ws, connector_key: 'exchange', entity_id: null, display_name: 'Exchange', status: 'active', secret_enc: seal(keys, { apiKey: 'k' }, { workspaceId: ws, recordId: id, purpose: SECRET_PURPOSE }), config_json: '{}', cursor: null, last_sync_at: null, last_success_at: null, last_error: null, created_by: null, created_at: at }).execute()
    })
    await withWorkspace(ws, () => s.sync.sync(id))
    gained = true
    await withWorkspace(ws, () => s.sync.sync(id))
    const conn = await withBypass('t', () => db.selectFrom('connections').select(['status', 'secret_enc']).where('id', '=', id).executeTakeFirstOrThrow())
    expect(conn).toEqual({ status: 'disconnected', secret_enc: null })
    const accounts = await withBypass('t', () => db.selectFrom('accounts').select('name').where('connection_id', '=', id).execute())
    expect(accounts.map((a) => a.name)).toEqual(['Exchange USD'])
    const loose = db as unknown as import('kysely').Kysely<any>
    const notes = (await withBypass('t', () => loose.selectFrom('activity_log').select('detail').where('workspace_id', '=', ws).where('action', '=', 'connection.notice').execute())) as Array<{ detail: string }>
    expect(notes.map((n) => n.detail).join(' ')).toMatch(/key deleted: the key can now trade or move money/)
  })
})
