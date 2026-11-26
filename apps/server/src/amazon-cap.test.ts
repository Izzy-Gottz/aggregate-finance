import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Connector } from '@agfn/contracts'
import { generateMasterKey, loadKeyRing } from '@agfn/security'
import { MemoryFileStore } from '@agfn/files'
import { newId } from '@agfn/db'
import { boot, type Booted } from './boot.ts'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'

const BASE = 'http://localhost:8787'
let booted: Booted
let app: ReturnType<typeof createApp>
let outbox: string[]
let begins: number

let lastState = ''
let connects = 0

// Amazon-shaped: a redirect to Seller Central; the callback names the seller (selling_partner_id).
const fakeAmazon = (): Connector => ({
  describe: () => ({ key: 'amazon', name: 'Amazon', group: 'payments', provides: ['transactions'], freshness: 'hours', auth: 'oauth' }),
  begin: async (ctx: { state: string }) => {
    begins++
    lastState = ctx.state
    return { kind: 'oauth' as const, url: `https://sellercentral.amazon.com/apps/authorize/consent?state=${ctx.state}` }
  },
  connect: async (input: Record<string, unknown>) => {
    connects++
    return { secret: {}, config: { sellerId: input.selling_partner_id, displayName: 'Amazon' } }
  },
  health: async () => ({ status: 'ok' }),
  sync: async () => ({ events: [], cursor: null, hasMore: false }),
}) as never

beforeEach(async () => {
  outbox = []
  begins = 0
  connects = 0
  const config = { ...loadConfig({ AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: BASE, WEB_DIST: '/nonexistent' }), runWorker: false }
  booted = await boot({ config, keys: loadKeyRing({ AGFN_MASTER_KEY: generateMasterKey() }), mailer: { send: async (m) => void outbox.push(m.text) }, connectors: [fakeAmazon as never], fileStore: new MemoryFileStore() })
  app = createApp(booted.services)
})
afterEach(() => booted.shutdown())

async function signIn(email: string): Promise<string> {
  await app.request('/api/auth/sign-in/magic-link', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ email, callbackURL: '/' }) })
  const link = outbox.at(-1)!.match(/https?:\/\/\S+/)![0]
  const res = await app.request(link.replace(BASE, ''), { headers: { origin: BASE } })
  const db = booted.services.db
  const p = await db.selectFrom('people').select(['id', 'auth_user_id']).where('email', '=', email).executeTakeFirstOrThrow()
  const anyDb = db as unknown as import('kysely').Kysely<Record<string, Record<string, unknown>>>
  await anyDb.insertInto('passkey').values({ id: `pk_${p.id}`, name: 'Mac', publicKey: 'x', userId: p.auth_user_id, credentialID: `cred_${p.id}`, counter: 0, deviceType: 'singleDevice', backedUp: 0, transports: 'internal', createdAt: new Date().toISOString() }).execute()
  await db.insertInto('reauth_events').values({ id: `re_${p.id}`, person_id: p.id, method: 'passkey', at: new Date().toISOString() }).execute()
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
}
const post = (cookie: string, body: unknown = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie }, body: JSON.stringify(body) })

async function workspace(email: string): Promise<{ cookie: string; ws: string }> {
  const cookie = await signIn(email)
  const r = (await (await app.request('/api/workspaces', post(cookie, { companyName: 'Acme' }))).json()) as { workspaceId?: string; id?: string }
  return { cookie, ws: (r.workspaceId ?? r.id)! }
}
async function addAmazon(ws: string, sellerId: string, status: 'active' | 'disconnected' = 'active'): Promise<string> {
  const id = newId()
  await booted.services.db.insertInto('connections').values({ id, workspace_id: ws, connector_key: 'amazon', entity_id: null, display_name: 'Amazon', status, secret_enc: null, config_json: JSON.stringify({ sellerId }), cursor: null, last_sync_at: null, last_success_at: null, last_error: null, created_by: null, created_at: new Date().toISOString() }).execute()
  return id
}
const callback = (cookie: string, seller: string) => app.request(`/api/connectors/amazon/callback?state=${encodeURIComponent(lastState)}&selling_partner_id=${seller}&spapi_oauth_code=x`, { headers: { origin: BASE, cookie } })

describe('amazon seller cap', () => {
  const base = { AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: BASE }
  it('reads the setting; hosted defaults to 25 (Amazon’s limit for an unlisted app); self-hosted has no cap', () => {
    expect(loadConfig({ ...base, AGFN_AMAZON_MAX_SELLERS: '5' }).amazonMaxSellers).toBe(5)
    expect(loadConfig(base).amazonMaxSellers).toBeUndefined()
    expect(loadConfig({ ...base, AGFN_HOSTED: '1' }).amazonMaxSellers).toBe(25)
  })

  it('counts distinct sellers everywhere, disconnected too; a new workspace is told plainly before Amazon; one that has it may reconnect', async () => {
    booted.services.config.amazonMaxSellers = 2
    const a = await workspace('a@example.com')
    const b = await workspace('b@example.com')
    await addAmazon(a.ws, 'A1SELLER')
    await addAmazon(a.ws, 'A1SELLER') // the same seller twice is one
    await addAmazon(b.ws, 'B2SELLER', 'disconnected') // still authorized on Amazon's side
    const c = await workspace('c@example.com')
    const full = await app.request('/api/connectors/amazon/start', post(c.cookie))
    expect(full.status).toBe(409)
    const body = (await full.json()) as { error: string; limit: number; message: string }
    expect(body).toMatchObject({ error: 'amazon_limit', limit: 2 })
    expect(body.message).toMatch(/The Amazon beta is full/)
    expect(begins).toBe(0) // never sent to Amazon
    expect((await app.request('/api/connectors/amazon/start', post(b.cookie))).status).toBe(200)
  })

  it('on the way back, a new seller past the limit stops before the code exchange; a counted seller passes', async () => {
    booted.services.config.amazonMaxSellers = 1
    const a = await workspace('a@example.com')
    await addAmazon(a.ws, 'A1SELLER')
    // a reconnects (allowed at start), but comes back as a different seller: refused before connect().
    expect((await app.request('/api/connectors/amazon/start', post(a.cookie))).status).toBe(200)
    const refused = await callback(a.cookie, 'Z9NEWSELLER')
    expect(decodeURIComponent(refused.headers.get('location') ?? '')).toMatch(/The Amazon beta is full/)
    expect(connects).toBe(0)
    expect((await app.request('/api/connectors/amazon/start', post(a.cookie))).status).toBe(200)
    // A seller already counted passes the cap (here the usual "already connected" check answers instead).
    const again = await callback(a.cookie, 'A1SELLER')
    expect(decodeURIComponent(again.headers.get('location') ?? '')).not.toMatch(/beta is full/)
    expect(connects).toBe(1)
  })

  it('no cap set: nothing is refused', async () => {
    const a = await workspace('a@example.com')
    expect((await app.request('/api/connectors/amazon/start', post(a.cookie))).status).toBe(200)
  })
})
