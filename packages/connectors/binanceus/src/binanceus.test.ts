// Binance.US connector: request signing, the two-step read-only check (connect and the first page of every sync run),
// the call allowlist, and the mapping of balances and USD-pair trades. Synthetic fixtures only. The check is UNPROVEN
// against a real key (connector.ts); these tests pin the rules Lead set, not Binance.US's real answers.
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ConnectionRef, TxnUpsert } from '@agfn/contracts'
import { MemoryRawSink, runSync, type FetchLike } from '@agfn/connector-sdk'
import { fakeClock } from '@agfn/connector-sdk/testing'
import {
  BinanceUsClient, BNUS_KEY_CANNOT_READ, BNUS_KEY_GAINED_RIGHTS, BNUS_KEY_TOO_STRONG, BNUS_KEY_UNPROVEN, createBinanceUsConnector,
  decAdd, decMul, flagsVerdict, PROBE_ORDER, READ_ONLY_PERMISSIONS, signedQuery, usdBase,
} from './index.ts'

const KEY = 'sampleKEYnotReal123'
const SECRET = 'sample-secret-not-real'
type Answer = { status: number; body: unknown } | 'network'
const ok = (body: unknown): Answer => ({ status: 200, body })
const err = (status: number, code: number, msg = 'x'): Answer => ({ status, body: { code, msg } })
const NO_TRADE = err(401, -2015, 'Invalid API-key, IP, or permissions for action.')

const ACCOUNT = (flags: Record<string, unknown> = { canTrade: false, canWithdraw: false }) => ({
  canDeposit: true,
  ...flags,
  balances: [
    { asset: 'USD', free: '1500.25', locked: '10.00' },
    { asset: 'BTC', free: '0.4', locked: '0.1' },
    { asset: 'ETH', free: '0.00000000', locked: '0.00000000' },
  ],
})
const PRICES = [{ symbol: 'BTCUSD', price: '60000.00' }, { symbol: 'BTCUSDT', price: '59990.00' }, { symbol: 'ETHUSD', price: '3000.00' }]
const INFO = { symbols: [{ symbol: 'BTCUSD', quoteAsset: 'USD' }, { symbol: 'BTCUSDT', quoteAsset: 'USDT' }, { symbol: 'ETHUSD', quoteAsset: 'USD' }, { symbol: 'ETHBTC', quoteAsset: 'BTC' }] }

interface Seen { method: string; path: string; query: string; headers: Record<string, string> }

function binance(over: Partial<Record<string, Answer | ((q: URLSearchParams) => Answer)>> = {}) {
  const calls: Seen[] = []
  const routes: Record<string, Answer | ((q: URLSearchParams) => Answer)> = {
    'GET /api/v3/account': ok(ACCOUNT()),
    'POST /api/v3/order/test': NO_TRADE,
    'GET /api/v3/ticker/price': ok(PRICES),
    'GET /api/v3/exchangeInfo': ok(INFO),
    'GET /api/v3/myTrades': ok([]),
    ...over,
  } as Record<string, Answer | ((q: URLSearchParams) => Answer)>
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    const method = init?.method ?? 'GET'
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    calls.push({ method, path: url.pathname, query: url.search.slice(1), headers })
    const r = routes[`${method} ${url.pathname}`]
    const a = typeof r === 'function' ? r(url.searchParams) : r
    if (!a) return new Response(JSON.stringify({ code: -1100, msg: 'no route' }), { status: 404 })
    if (a === 'network') throw new TypeError('fetch failed')
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } })
  }
  return { fetch, calls }
}

function make(over: Parameters<typeof binance>[0] = {}, lines: unknown[] = []) {
  const b = binance(over)
  const clock = fakeClock()
  const connector = createBinanceUsConnector({ keyLog: (l) => void lines.push(l) }, { raw: new MemoryRawSink(), fetch: b.fetch, clock, random: () => 0 })
  const conn: ConnectionRef = { id: 'conn_bnus', workspaceId: 'ws1', connectorKey: 'binanceus', secret: { apiKey: KEY, apiSecret: SECRET }, config: {} }
  return { connector, conn, calls: b.calls, clock }
}
const INPUT = { apiKey: KEY, apiSecret: SECRET }

describe('Binance.US request signing and the allowlist', () => {
  it('signs the exact query string with HMAC-SHA256 and sends the key in X-MBX-APIKEY', async () => {
    const m = make()
    await m.connector.connect(INPUT)
    const acct = m.calls[0]!
    expect(acct).toMatchObject({ method: 'GET', path: '/api/v3/account' })
    const [unsigned, sig] = acct.query.split('&signature=')
    expect(sig).toBe(createHmac('sha256', SECRET).update(unsigned!).digest('hex'))
    expect(unsigned).toBe(`timestamp=${Math.floor(m.clock.now())}&recvWindow=5000`)
    expect(acct.headers['x-mbx-apikey']).toBe(KEY)
    // The docs' example: echo -n "timestamp=$timestamp" | openssl dgst -sha256 -hmac $secret_key
    expect(signedQuery({ timestamp: 1 }, 'k')).toBe(`timestamp=1&signature=${createHmac('sha256', 'k').update('timestamp=1').digest('hex')}`)
  })

  it('sends only its own calls: an order, a withdrawal or a wrong method throws before a request leaves', async () => {
    const b = binance()
    const c = new BinanceUsClient({ apiKey: KEY, apiSecret: SECRET }, { fetch: b.fetch }) as unknown as { send: (m: string, p: string, q: object, s: boolean) => Promise<unknown> }
    await expect(c.send('POST', '/api/v3/order', { symbol: 'BTCUSD' }, true)).rejects.toThrow(/only reads/)
    await expect(c.send('POST', '/sapi/v1/capital/withdraw/apply', {}, true)).rejects.toThrow(/only reads/)
    await expect(c.send('GET', '/api/v3/order/test', {}, true)).rejects.toThrow(/only reads/)
    await expect(c.send('GET', '/api/v3/account', {}, false)).rejects.toThrow(/only reads/)
    expect(b.calls).toEqual([])
  })
})

describe('the read-only check (unproven against a real key)', () => {
  it('step 1: canTrade and canWithdraw must both be exactly false', () => {
    expect(flagsVerdict({ canTrade: false, canWithdraw: false })).toBe('ok')
    expect(flagsVerdict({ canTrade: true, canWithdraw: false })).toBe('too_strong')
    expect(flagsVerdict({ canTrade: false, canWithdraw: true })).toBe('too_strong')
    expect(flagsVerdict({ canTrade: false })).toBe('unknown')
    expect(flagsVerdict({ canWithdraw: false })).toBe('unknown')
    expect(flagsVerdict({ canTrade: 'false', canWithdraw: false })).toBe('unknown')
    expect(flagsVerdict(null)).toBe('unknown')
  })

  it('connect: both steps pass → saved; the order test is below-minimum, never retried, and sent only after step 1', async () => {
    const m = make()
    const out = await m.connector.connect(INPUT)
    expect(out.secret).toEqual(INPUT)
    expect(m.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/v3/account', 'POST /api/v3/order/test'])
    const q = new URLSearchParams(m.calls[1]!.query)
    expect(Object.fromEntries([...q].filter(([k]) => k in PROBE_ORDER))).toEqual(PROBE_ORDER)
    expect(Number(PROBE_ORDER.quantity)).toBeLessThan(0.00001)
  })

  it('connect refuses: flags true, flags missing, order test accepted, any code but -2015, network error, a key that can’t read', async () => {
    await expect(make({ 'GET /api/v3/account': ok(ACCOUNT({ canTrade: true, canWithdraw: false })) }).connector.connect(INPUT)).rejects.toMatchObject({ message: BNUS_KEY_TOO_STRONG })
    await expect(make({ 'GET /api/v3/account': ok(ACCOUNT({ canTrade: false, canWithdraw: true })) }).connector.connect(INPUT)).rejects.toMatchObject({ message: BNUS_KEY_TOO_STRONG })
    await expect(make({ 'GET /api/v3/account': ok(ACCOUNT({ canTrade: false })) }).connector.connect(INPUT)).rejects.toMatchObject({ message: BNUS_KEY_UNPROVEN })
    await expect(make({ 'POST /api/v3/order/test': ok({}) }).connector.connect(INPUT)).rejects.toMatchObject({ message: BNUS_KEY_TOO_STRONG })
    for (const a of [err(400, -1013, 'Filter failure: LOT_SIZE'), err(401, -2014), err(400, -1100), err(403, -2015 + 1), { status: 500, body: {} }, 'network' as const]) {
      await expect(make({ 'POST /api/v3/order/test': a }).connector.connect(INPUT)).rejects.toMatchObject({ message: BNUS_KEY_UNPROVEN })
    }
    await expect(make({ 'GET /api/v3/account': err(401, -2015) }).connector.connect(INPUT)).rejects.toMatchObject({ message: BNUS_KEY_CANNOT_READ })
    // A failed order test is never retried in-process.
    const r = make({ 'POST /api/v3/order/test': { status: 503, body: {} } })
    await r.connector.connect(INPUT).catch(() => undefined)
    expect(r.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    // Step 1 failing means the order test is never sent.
    const m = make({ 'GET /api/v3/account': ok(ACCOUNT({ canTrade: true, canWithdraw: true })) })
    await m.connector.connect(INPUT).catch(() => undefined)
    expect(m.calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('every sync run re-checks on its first page: rights gained → key_too_strong; unproven → transient; later pages don’t re-check', async () => {
    const strong = make({ 'GET /api/v3/account': ok(ACCOUNT({ canTrade: true, canWithdraw: false })) })
    await expect(strong.connector.sync(strong.conn, null)).rejects.toMatchObject({ kind: 'auth', code: 'key_too_strong', message: BNUS_KEY_GAINED_RIGHTS })
    const traded = make({ 'POST /api/v3/order/test': ok({}) })
    await expect(traded.connector.sync(traded.conn, null)).rejects.toMatchObject({ kind: 'auth', code: 'key_too_strong' })
    const unsure = make({ 'POST /api/v3/order/test': err(400, -1013) })
    await expect(unsure.connector.sync(unsure.conn, null)).rejects.toMatchObject({ kind: 'transient' })
    const gone = make({ 'GET /api/v3/account': err(401, -2015) })
    const e = await gone.connector.sync(gone.conn, null).catch((x) => x)
    expect(e).toMatchObject({ kind: 'auth', message: BNUS_KEY_CANNOT_READ })
    expect(e.code).not.toBe('key_too_strong')

    const m = make()
    const first = await m.connector.sync(m.conn, null)
    expect(m.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    await m.connector.sync(m.conn, first.cursor)
    expect(m.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })
})

describe('mapping', () => {
  it('USD is money; crypto is a holding valued at its USD pair (never USDT); zero balances not held before are skipped', async () => {
    const m = make()
    const { events } = await m.connector.sync(m.conn, null)
    const snaps = events.filter((e) => e.type === 'balance.snapshot') as Array<{ accountExternalId: string; current: { minor: number; currency: string }; holdings?: Array<{ quantity: string; value: { minor: number; currency: string } }> }>
    expect(snaps.map((s) => s.accountExternalId).sort()).toEqual(['binanceus:BTC', 'binanceus:USD'])
    expect(snaps.find((s) => s.accountExternalId === 'binanceus:USD')!.current).toEqual({ minor: 151025, currency: 'USD' })
    expect(snaps.find((s) => s.accountExternalId === 'binanceus:BTC')!.holdings![0]).toMatchObject({ quantity: '0.5', value: { minor: 3_000_000, currency: 'USD' } })
    expect(usdBase('BTCUSDT')).toBeUndefined()
    expect(usdBase('BTCUSD')).toBe('BTC')
    expect(decAdd('0.4', '0.10')).toBe('0.50')
    expect(decMul('0.5', '60000.00')).toBe('30000.000')
  })

  it('walks USD-pair trades by id: a buy pays quoteQty plus a USD fee, a sell receives it less the fee', async () => {
    const trades = [
      { symbol: 'BTCUSD', id: 7, orderId: 1, price: '60000.00', qty: '0.01', quoteQty: '600.00', commission: '0.60', commissionAsset: 'USD', time: Date.UTC(2026, 10, 1), isBuyer: true },
      { symbol: 'BTCUSD', id: 8, orderId: 2, price: '61000.00', qty: '0.01', quoteQty: '610.00', commission: '0.00001', commissionAsset: 'BNB', time: Date.UTC(2026, 10, 2), isBuyer: false },
    ]
    const m = make({ 'GET /api/v3/myTrades': (q) => ok(q.get('symbol') === 'BTCUSD' && q.get('fromId') === '0' ? trades : []) })
    const out = await runSync(m.connector, m.conn, null)
    const txns = out.events.filter((e) => e.type === 'txn.upsert') as TxnUpsert[]
    expect(txns.map((t) => [t.externalId, t.amount.minor, t.date])).toEqual([['x:BTCUSD:7', -60060, '2026-11-01'], ['x:BTCUSD:8', 61000, '2026-11-02']])
    expect(txns.every((t) => t.accountExternalId === 'binanceus:USD' && t.categoryHint === 'CRYPTO_TRADE')).toBe(true)
    // ETHUSD isn't walked (ETH never held); next run starts BTCUSD after id 8.
    expect(m.calls.filter((c) => c.path === '/api/v3/myTrades').map((c) => new URLSearchParams(c.query).get('symbol'))).toEqual(['BTCUSD'])
    const again = make({ 'GET /api/v3/myTrades': (q) => ok([]) })
    await runSync(again.connector, again.conn, out.cursor)
    expect(new URLSearchParams(again.calls.find((c) => c.path === '/api/v3/myTrades')!.query).get('fromId')).toBe('9')
  })

  it('the drawer says read-only only', async () => {
    const b = await make().connector.begin()
    expect(b.kind === 'api_key' && b.permissions).toContain(READ_ONLY_PERMISSIONS)
  })
})

describe('the key-check log', () => {
  it('records each check’s verdict and codes, never the key or secret', async () => {
    const lines: unknown[] = []
    await make({}, lines).connector.connect(INPUT)
    await make({ 'GET /api/v3/account': ok(ACCOUNT({ canTrade: false, canWithdraw: true })) }, lines).connector.connect(INPUT).catch(() => undefined)
    expect(lines).toEqual([
      { provider: 'binanceus', at: 'connect', access: 'read_only', steps: [{ call: 'account', code: 'canTrade=false,canWithdraw=false' }, { call: 'order_test', code: '-2015' }] },
      { provider: 'binanceus', at: 'connect', access: 'can_trade_or_withdraw', steps: [{ call: 'account', code: 'canTrade=false,canWithdraw=true' }] },
    ])
    expect(JSON.stringify(lines)).not.toContain(KEY)
    expect(JSON.stringify(lines)).not.toContain(SECRET)
  })
})
