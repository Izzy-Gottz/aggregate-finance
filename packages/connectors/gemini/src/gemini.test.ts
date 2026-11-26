// Gemini connector: the signed request shape, the Auditor-only gate (connect and every sync), the read allowlist,
// and the mapping of balances, fiat transfers and fiat-pair trades. Synthetic fixtures only.
import { createHmac } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ConnectionRef, TxnUpsert } from '@agfn/contracts'
import { ConnectorError, MemoryRawSink, runSync, type FetchLike } from '@agfn/connector-sdk'
import { fakeClock } from '@agfn/connector-sdk/testing'
import { createGeminiConnector, decMul, fiatPair, GEMINI_KEY_GAINED_RIGHTS, GEMINI_KEY_TOO_STRONG, GEMINI_MASTER_KEY, GEMINI_NO_SUBACCOUNTS, GEMINI_NOT_AUDITOR, GEMINI_ROLES_UNCLEAR, GeminiClient, READ_ONLY_PERMISSIONS, resetGeminiNonces, rolesVerdict, signGemini } from './index.ts'

beforeEach(() => resetGeminiNonces())

const KEY = 'account-sampleKEY123'
const SECRET = 'sample-secret-not-real'
const AUDITOR = { isAuditor: true, isFundManager: false, isTrader: false }

type Body = Record<string, unknown>
interface Seen { path: string; method: string; payload: Body; headers: Record<string, string>; body: unknown }

function gemini(handlers: Record<string, (p: Body) => unknown>, roles: unknown | (() => unknown) = AUDITOR) {
  const calls: Seen[] = []
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    const payload = headers['x-gemini-payload'] ? (JSON.parse(Buffer.from(headers['x-gemini-payload'], 'base64').toString('utf8')) as Body) : {}
    calls.push({ path: url.pathname, method: init?.method ?? 'GET', payload, headers, body: init?.body })
    const h = url.pathname === '/v1/roles' ? () => (typeof roles === 'function' ? (roles as () => unknown)() : roles) : handlers[url.pathname]
    if (!h) return new Response(JSON.stringify({ result: 'error', reason: 'NotFound' }), { status: 404 })
    const out = h(payload)
    if (out instanceof Response) return out
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch, calls }
}

const BALANCES = [
  { currency: 'USD', amount: '1500.255', amountNotional: '1500.255' },
  { currency: 'BTC', amount: '0.5', amountNotional: '30000.00' },
  { currency: 'ETH', amount: '0', amountNotional: '0' },
]
const SYMBOLS = ['btcusd', 'btcgusd', 'ethusd', 'btcusdperp', 'ethbtc', 'btceur']

function make(handlers: Record<string, (p: Body) => unknown> = {}, roles?: unknown) {
  const g = gemini({ '/v1/notionalbalances/usd': () => BALANCES, '/v1/symbols': () => SYMBOLS, '/v2/transfers': () => [], '/v1/mytrades': () => [], ...handlers }, roles)
  const clock = fakeClock()
  const connector = createGeminiConnector({}, { raw: new MemoryRawSink(), fetch: g.fetch, clock, random: () => 0 })
  const conn: ConnectionRef = { id: 'conn_gem', workspaceId: 'ws1', connectorKey: 'gemini', secret: { apiKey: KEY, apiSecret: SECRET }, config: {} }
  return { connector, conn, calls: g.calls, clock }
}

describe('Gemini request signing', () => {
  it('payload in the header as base64 JSON, hex HMAC-SHA384 of that base64, empty body, text/plain', async () => {
    const m = make()
    const start = m.clock.now()
    await m.connector.connect({ apiKey: KEY, apiSecret: SECRET })
    const roles = m.calls[0]!
    expect(roles).toMatchObject({ path: '/v1/roles', method: 'POST', body: '' })
    expect(roles.payload).toEqual({ request: '/v1/roles', nonce: Math.floor(start / 1000) })
    expect(roles.headers['x-gemini-signature']).toBe(createHmac('sha384', SECRET).update(roles.headers['x-gemini-payload']!).digest('hex'))
    expect(roles.headers).toMatchObject({ 'content-type': 'text/plain', 'cache-control': 'no-cache', 'x-gemini-apikey': KEY })
    // The docs' cURL example signs the base64 text exactly: echo -n "$PAYLOAD" | openssl dgst -sha384 -hmac "$API_SECRET".
    const s = signGemini({ request: '/v1/order/status', nonce: 1776294447, order_id: 105575824 }, 'GEMINI_API_SECRET')
    expect(Buffer.from(s.payload, 'base64').toString()).toBe('{"request":"/v1/order/status","nonce":1776294447,"order_id":105575824}')
    expect(s.signature).toMatch(/^[0-9a-f]{96}$/)
  })

  it('sends only the read endpoints: anything else throws before a request leaves', async () => {
    const g = gemini({})
    const c = new GeminiClient({ apiKey: KEY, apiSecret: SECRET }, { fetch: g.fetch })
    await expect(c.call('/v1/order/new', { symbol: 'btcusd' })).rejects.toThrow(/only reads/)
    await expect(c.call('/v1/withdraw/btc')).rejects.toThrow(/only reads/)
    await expect(c.get('/v1/roles')).rejects.toThrow(/only reads/)
    expect(g.calls).toEqual([])
  })
})

describe('the read-only gate', () => {
  it('Auditor alone passes; any trading, fund-manager or admin role, a master key, or no Auditor is refused', () => {
    expect(rolesVerdict(AUDITOR)).toBe('ok')
    expect(rolesVerdict({ ...AUDITOR, isTrader: true })).toBe('too_strong')
    expect(rolesVerdict({ ...AUDITOR, isFundManager: true })).toBe('too_strong')
    expect(rolesVerdict({ isAuditor: false, isFundManager: false, isTrader: true })).toBe('too_strong')
    expect(rolesVerdict({ ...AUDITOR, isAccountAdmin: false, counterparty_id: 'EMONNYXJ' })).toBe('master')
    expect(rolesVerdict({ ...AUDITOR, counterparty_id: 'EMONNYXJ' })).toBe('master')
    expect(rolesVerdict({ ...AUDITOR, isAccountAdmin: false })).toBe('master')
    expect(rolesVerdict({ ...AUDITOR, isAccountAdmin: true, counterparty_id: 'EMONNYXJ' })).toBe('too_strong')
    expect(rolesVerdict({ isAuditor: false, isFundManager: false, isTrader: false })).toBe('not_auditor')
    expect(rolesVerdict(null)).toBe('not_auditor')
  })

  it('connect refuses a Trader key, a Fund Manager key, a master key and a non-Auditor key, before reading anything', async () => {
    for (const [roles, msg] of [
      [{ isAuditor: false, isFundManager: false, isTrader: true }, GEMINI_KEY_TOO_STRONG],
      [{ isAuditor: false, isFundManager: true, isTrader: true }, GEMINI_KEY_TOO_STRONG],
      [{ isAuditor: false, isFundManager: false, isTrader: false }, GEMINI_NOT_AUDITOR],
      [{ ...AUDITOR, counterparty_id: 'X', isAccountAdmin: false }, GEMINI_MASTER_KEY],
    ] as const) {
      const m = make({}, roles)
      await expect(m.connector.connect({ apiKey: KEY, apiSecret: SECRET })).rejects.toThrow(msg)
      expect(m.calls.map((c) => c.path)).toEqual(['/v1/roles'])
    }
    const m = make()
    // A master- key whose roles answer leaves out isAccountAdmin can't be proven Auditor-only: refused.
    await expect(m.connector.connect({ apiKey: 'master-abc', apiSecret: SECRET })).rejects.toThrow(GEMINI_ROLES_UNCLEAR)
    expect(m.calls.map((c) => c.path)).toEqual(['/v1/roles'])
    m.calls.length = 0
    expect((await m.connector.connect({ apiKey: KEY, apiSecret: SECRET })).secret).toEqual({ apiKey: KEY, apiSecret: SECRET })
  })

  it('every sync call checks first: a key that gained a role stops with key_too_strong before any read', async () => {
    let roles: unknown = AUDITOR
    const m = make({}, () => roles)
    const first = await m.connector.sync(m.conn, null)
    expect(first.hasMore).toBe(true)
    roles = { ...AUDITOR, isTrader: true }
    const before = m.calls.length
    const e = await m.connector.sync(m.conn, first.cursor).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ConnectorError)
    expect(e).toMatchObject({ kind: 'auth', code: 'key_too_strong', forUser: true, message: GEMINI_KEY_GAINED_RIGHTS })
    expect(m.calls.slice(before).map((c) => c.path)).toEqual(['/v1/roles'])
  })

  it('the drawer says read-only keys only', async () => {
    const b = await make().connector.begin()
    expect(b.kind === 'api_key' && b.permissions).toContain(READ_ONLY_PERMISSIONS)
    expect(READ_ONLY_PERMISSIONS).toContain('Read-only keys only. Aggregate checks the key’s permissions and refuses any key that can trade, deposit or withdraw.')
  })
})

describe('mapping and paging', () => {
  it('fiat is money, crypto is XXX with a dollar holding; fiat transfers and fiat-pair trades are rows', async () => {
    const transfers = [
      { type: 'Deposit', status: 'Complete', timestampms: Date.parse('2026-10-01T10:00:00Z'), eid: 11, currency: 'USD', amount: '2000', method: 'ACH' },
      { type: 'Withdrawal', status: 'Pending', timestampms: Date.parse('2026-10-02T10:00:00Z'), eid: 12, currency: 'USD', amount: '100' },
      { type: 'Deposit', status: 'Complete', timestampms: Date.parse('2026-10-03T10:00:00Z'), eid: 13, currency: 'BTC', amount: '0.1' },
    ]
    const trades: Record<string, unknown[]> = {
      btcusd: [{ price: '60000.10', amount: '0.5', timestampms: Date.parse('2026-10-04T10:00:00Z'), type: 'Buy', fee_currency: 'USD', fee_amount: '30.0005', tid: 501, break: '' }],
      ethusd: [{ price: '3000', amount: '1.25', timestampms: Date.parse('2026-10-05T10:00:00Z'), type: 'Sell', fee_currency: 'USD', fee_amount: '1.5', tid: 502, break: 'full' }],
    }
    const m = make({ '/v2/transfers': (p) => ((p.timestamp as number) > 0 ? [] : transfers), '/v1/mytrades': (p) => ((p.timestamp as number) > 0 ? [] : (trades[p.symbol as string] ?? [])) })
    const r = await runSync(m.connector, m.conn, null)
    const accounts = r.events.filter((e) => e.type === 'account.upsert')
    expect(accounts.map((a) => [a.externalId, a.type === 'account.upsert' && a.currency])).toEqual([['gemini:USD', 'USD'], ['gemini:BTC', 'XXX']])
    const btc = r.events.find((e) => e.type === 'balance.snapshot' && e.accountExternalId === 'gemini:BTC')
    expect(btc).toMatchObject({ holdings: [{ ticker: 'BTC', quantity: '0.5', value: { minor: 3_000_000, currency: 'USD' } }] })
    expect(r.events.find((e) => e.type === 'balance.snapshot' && e.accountExternalId === 'gemini:USD')).toMatchObject({ current: { minor: 150026, currency: 'USD' } })
    const rows = r.events.filter((e): e is TxnUpsert => e.type === 'txn.upsert')
    expect(rows.map((t) => [t.externalId, t.amount.minor, t.status, t.categoryHint])).toEqual([
      ['t:11', 200000, 'posted', undefined],
      ['t:12', -10000, 'pending', undefined],
      // 0.5 × 60000.10 = 30000.05, plus the 30.0005 USD fee → 30030.05.
      ['x:501', -3003005, 'posted', 'CRYPTO_TRADE'],
      // A fully broken trade never happened.
      ['x:502', 375000 - 150, 'void', 'CRYPTO_TRADE'],
    ])
    // Only spot pairs quoted in fiat are walked: not GUSD pairs, perpetuals or crypto-quoted ones.
    expect([...new Set(m.calls.filter((c) => c.path === '/v1/mytrades').map((c) => c.payload.symbol))]).toEqual(['btceur', 'btcusd', 'ethusd'])
    // Transfers keep Gemini's limit of one request per 5 s.
    expect(m.clock.sleeps.every((s) => s <= 5000)).toBe(true)
  })

  it('walks trades forward a full page at a time, and transfers 50 at a time, as Gemini’s docs describe', async () => {
    const trade = (i: number) => ({ price: '1', amount: '1', timestampms: 1_000_000 + i, type: 'Buy', tid: i })
    const all = Array.from({ length: 501 }, (_, i) => trade(i))
    const tr = (i: number) => ({ type: 'Deposit', status: 'Complete', timestampms: 2_000_000 + i, eid: i, currency: 'USD', amount: '1' })
    const allT = Array.from({ length: 60 }, (_, i) => tr(i))
    const m = make({
      '/v1/symbols': () => ['btcusd'],
      '/v1/mytrades': (p) => all.filter((t) => t.timestampms >= (p.timestamp as number)).slice(0, p.limit_trades as number).reverse(),
      '/v2/transfers': (p) => allT.filter((t) => t.timestampms >= (p.timestamp as number)).slice(0, p.limit_transfers as number).reverse(),
    })
    const r = await runSync(m.connector, m.conn, null)
    const ids = r.events.filter((e) => e.type === 'txn.upsert').map((e) => e.externalId)
    expect(ids.filter((x) => x.startsWith('x:'))).toHaveLength(501)
    expect(ids.filter((x) => x.startsWith('t:'))).toHaveLength(60)
    expect(m.calls.filter((c) => c.path === '/v2/transfers').map((c) => c.payload.timestamp)).toEqual([0, 2_000_050])
    // One /v2/transfers request per 5 s (Gemini's limit): the second page's nonce is at least 5 s after the first.
    const tn = m.calls.filter((c) => c.path === '/v2/transfers').map((c) => c.payload.nonce as number)
    expect(tn[1]! - tn[0]!).toBeGreaterThanOrEqual(5)
  })

  it('nonces strictly increase per key, across clients: a second call in the same second waits for the next', async () => {
    const m = make()
    await m.connector.connect({ apiKey: KEY, apiSecret: SECRET })
    await m.connector.sync(m.conn, null)
    const n = m.calls.filter((c) => c.method === 'POST').map((c) => c.payload.nonce as number)
    expect(n.length).toBeGreaterThan(3)
    for (let i = 1; i < n.length; i++) expect(n[i]!).toBeGreaterThan(n[i - 1]!)
  })

  it('a 429 is rate_limited; InvalidNonce tells the person to use a time-based nonce', async () => {
    const m = make({ '/v1/notionalbalances/usd': () => new Response(JSON.stringify({ result: 'error', reason: 'RateLimited' }), { status: 429, headers: { 'retry-after': '3' } }) })
    await expect(m.connector.sync(m.conn, null)).rejects.toMatchObject({ kind: 'rate_limited', retryAfterMs: 3000 })
    const n = make({}, () => new Response(JSON.stringify({ result: 'error', reason: 'InvalidNonce', message: 'Nonce too old' }), { status: 400 }))
    await expect(n.connector.connect({ apiKey: KEY, apiSecret: SECRET })).rejects.toThrow(/Time-based nonce/)
  })

  it('exact decimal arithmetic and fiat pairs', () => {
    expect(decMul('60000.10', '0.5')).toBe('30000.050')
    expect(decMul('0.00000001', '3')).toBe('0.00000003')
    expect(fiatPair('btcusd')).toEqual(['btc', 'usd'])
    expect(fiatPair('gusdusd')).toEqual(['gusd', 'usd'])
    expect(fiatPair('btcgusd')).toBeUndefined()
    expect(fiatPair('btcgusdperp')).toBeUndefined()
    expect(fiatPair('ethbtc')).toBeUndefined()
  })
})

describe('master keys (group accounts)', () => {
  const MASTER = 'master-sampleKEY123'
  const M_AUDITOR = { counterparty_id: 'EMONNYXJ', isAuditor: true, isFundManager: false, isTrader: false, isAccountAdmin: false }
  const SUBS = [
    { name: 'Primary', account: 'primary', type: 'exchange', counterparty_id: 'A', created: 2000, status: 'open' },
    { name: 'Trading Desk', account: 'trading-desk', type: 'exchange', counterparty_id: 'B', created: 1500, status: 'open' },
    { name: 'Vault', account: 'vault', type: 'custody', counterparty_id: null, created: 1000, status: 'open' },
    { name: 'Old', account: 'old', type: 'exchange', counterparty_id: 'C', created: 900, status: 'closed' },
  ]
  const BAL: Record<string, unknown[]> = { primary: [{ currency: 'USD', amount: '10', amountNotional: '10' }], 'trading-desk': [{ currency: 'USD', amount: '20', amountNotional: '20' }] }
  const master = (roles: unknown = M_AUDITOR, subs: unknown = SUBS) => {
    const m = make({ '/v1/account/list': () => subs, '/v1/notionalbalances/usd': (p) => BAL[p.account as string] ?? [] }, roles)
    return { ...m, conn: { ...m.conn, secret: { apiKey: MASTER, apiSecret: SECRET } } }
  }

  it('the master rule: Auditor true and every other flag exactly false; counterparty_id is allowed there', () => {
    expect(rolesVerdict(M_AUDITOR, 'master')).toBe('ok')
    for (const f of ['isTrader', 'isFundManager', 'isAccountAdmin']) {
      expect(rolesVerdict({ ...M_AUDITOR, [f]: true }, 'master')).toBe('too_strong')
      const { [f]: _gone, ...missing } = M_AUDITOR as Record<string, unknown>
      expect(rolesVerdict(missing, 'master')).toBe('unclear')
      expect(rolesVerdict({ ...M_AUDITOR, [f]: 'false' }, 'master')).toBe('unclear')
    }
    expect(rolesVerdict({ ...M_AUDITOR, isAuditor: undefined }, 'master')).toBe('unclear')
    expect(rolesVerdict({ ...M_AUDITOR, isAuditor: false }, 'master')).toBe('not_auditor')
    expect(rolesVerdict(null, 'master')).toBe('unclear')
    // The same answer on an account- key is still refused as a master-shaped answer.
    expect(rolesVerdict(M_AUDITOR)).toBe('master')
  })

  it('connect takes a master Auditor key, lists the group, and reads the first open exchange subaccount with `account`', async () => {
    const m = master()
    const r = await m.connector.connect({ apiKey: MASTER, apiSecret: SECRET })
    expect(r.config).toMatchObject({ subaccounts: 2 })
    expect(m.calls.map((c) => [c.path, c.payload.account])).toEqual([['/v1/roles', undefined], ['/v1/account/list', undefined], ['/v1/notionalbalances/usd', 'primary']])
    await expect(master({ ...M_AUDITOR, isTrader: true }).connector.connect({ apiKey: MASTER, apiSecret: SECRET })).rejects.toThrow(GEMINI_KEY_TOO_STRONG)
    await expect(master(M_AUDITOR, [SUBS[2], SUBS[3]]).connector.connect({ apiKey: MASTER, apiSecret: SECRET })).rejects.toThrow(GEMINI_NO_SUBACCOUNTS)
    await expect(master(M_AUDITOR, [{ ...SUBS[0], account: 'Bad Name!' }]).connector.connect({ apiKey: MASTER, apiSecret: SECRET })).rejects.toMatchObject({ kind: 'transient' })
  })

  it('a sync run reads each open exchange subaccount as its own accounts, sending `account` on every private call', async () => {
    const m = master()
    const r = await runSync(m.connector, m.conn, null)
    const ids = r.events.filter((e) => e.type === 'account.upsert').map((a) => [a.externalId, a.type === 'account.upsert' && a.name])
    expect(ids).toEqual([['gemini:primary:USD', 'Gemini Primary USD'], ['gemini:trading-desk:USD', 'Gemini Trading Desk USD']])
    const priv = m.calls.filter((c) => c.method === 'POST' && !['/v1/roles', '/v1/account/list'].includes(c.path))
    expect(priv.length).toBeGreaterThan(0)
    expect(priv.every((c) => c.payload.account === 'primary' || c.payload.account === 'trading-desk')).toBe(true)
    expect(m.calls.some((c) => c.payload.account === 'vault' || c.payload.account === 'old')).toBe(false)
    expect(m.calls.filter((c) => c.path === '/v1/account/list')).toHaveLength(1)
  })

  it('the group list is re-read at the start of every run, so a new subaccount is picked up', async () => {
    let subs: unknown[] = [SUBS[0]]
    const m = make({ '/v1/account/list': () => subs, '/v1/notionalbalances/usd': (p) => BAL[p.account as string] ?? [] }, M_AUDITOR)
    const conn = { ...m.conn, secret: { apiKey: MASTER, apiSecret: SECRET } }
    const one = await runSync(m.connector, conn, null)
    subs = [SUBS[0], SUBS[1]]
    const two = await runSync(m.connector, conn, one.cursor)
    expect(m.calls.filter((c) => c.path === '/v1/account/list')).toHaveLength(2)
    expect(two.events.some((e) => e.type === 'account.upsert' && e.externalId === 'gemini:trading-desk:USD')).toBe(true)
  })

  it('every sync call re-checks a master key: gained rights → key_too_strong; an unclear answer stops the sync', async () => {
    let roles: unknown = M_AUDITOR
    const m = master(() => roles)
    const first = await m.connector.sync(m.conn, null)
    roles = { ...M_AUDITOR, isAccountAdmin: true }
    await expect(m.connector.sync(m.conn, first.cursor)).rejects.toMatchObject({ kind: 'auth', code: 'key_too_strong' })
    roles = { ...M_AUDITOR, isAccountAdmin: undefined }
    await expect(m.connector.sync(m.conn, first.cursor)).rejects.toMatchObject({ kind: 'transient' })
  })

  it('the client can call /v1/account/list and still nothing outside its read list', async () => {
    const c = new GeminiClient({ apiKey: MASTER, apiSecret: SECRET }, { fetch: async () => new Response('[]', { headers: { 'content-type': 'application/json' } }) })
    await expect(c.call('/v1/account/list')).resolves.toEqual([])
    await expect(c.call('/v1/account/create')).rejects.toThrow(/only reads/)
  })
})

