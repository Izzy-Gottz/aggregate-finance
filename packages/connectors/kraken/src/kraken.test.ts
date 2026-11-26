// Kraken: read-only proof (connect and every sync), the client's allowlist, signing, mapping, ledger paging, errors.
// Synthetic fixtures only; the signing vector is Kraken's own documented example.
import { describe, expect, it } from 'vitest'
import type { ConnectionRef, NormalizedEvent, TxnUpsert, BalanceSnapshot } from '@agfn/contracts'
import { ConnectorError, MemoryRawSink, runSync } from '@agfn/connector-sdk'
import { fakeClock, fixtureFetch, type FixtureResponse } from '@agfn/connector-sdk/testing'
import { createKrakenConnector, KRAKEN_READ_ONLY, KrakenClient, krakenSignature, mapLedger, nextNonce, parseAsset, PERMISSION_DENIED, PROBES } from './index.ts'

// A synthetic secret in the documented shape (base64, 64 bytes); not a real key.
const SECRET = Buffer.alloc(64, 7).toString('base64')
const KEY = { apiKey: 'sample-api-key', apiSecret: SECRET }
const conn: ConnectionRef = { id: 'conn_kr', workspaceId: 'ws1', connectorKey: 'kraken', secret: KEY, config: {} }
const denied = { json: { error: [PERMISSION_DENIED] } }
const ok = (result: unknown): FixtureResponse => ({ json: { error: [], result } })

interface World {
  /** Override one private method's answer. */
  over?: Record<string, FixtureResponse | FixtureResponse[]>
  balances?: Record<string, { balance: string; hold_trade?: string }>
  ledgerPages?: Array<{ ledger: Record<string, unknown>; next?: string }>
  prices?: Record<string, string>
}

function world(w: World = {}) {
  const balances = w.balances ?? { ZUSD: { balance: '1250.5000', hold_trade: '0' }, XXBT: { balance: '0.5000000000', hold_trade: '0' }, 'USDT.F': { balance: '0.00000000' } }
  const pages = w.ledgerPages ?? [{ ledger: {} }]
  const prices = w.prices ?? { XBTUSD: '60000.0' }
  const served = new Map<string, number>()
  const f = fixtureFetch([
    {
      method: 'POST',
      match: '/0/private/',
      respond: (u, body) => {
        const m = u.pathname.replace('/0/private/', '')
        const o = w.over?.[m]
        if (o) {
          const list = Array.isArray(o) ? o : [o]
          const i = served.get(m) ?? 0
          served.set(m, i + 1)
          return list[Math.min(i, list.length - 1)]!
        }
        if (m === 'Balance') return ok(Object.fromEntries(Object.entries(balances).map(([k, v]) => [k, v.balance])))
        if (m === 'BalanceEx') return ok(balances)
        if (m === 'Ledgers') {
          const b = body as Record<string, string>
          const i = b.cursor ? Number(b.cursor.replace('c', '')) : 0
          const p = pages[i] ?? { ledger: {} }
          return ok({ ledger: p.ledger, count: null, ...(p.next ? { cursor: { next: p.next } } : {}) })
        }
        return denied // every probe: refused
      },
    },
    { method: 'GET', match: '/0/public/Ticker', respond: (u) => {
      const pair = u.searchParams.get('pair') ?? ''
      return prices[pair] ? ok({ [`X${pair}`]: { c: [prices[pair], '0.1'] } }) : { json: { error: ['EQuery:Unknown asset pair'] } }
    } },
  ])
  const connector = createKrakenConnector({ deps: { raw: new MemoryRawSink(), fetch: f.fetch, clock: fakeClock(), random: () => 0 } })
  const privateCalls = () => f.calls.filter((c) => c.url.includes('/0/private/')).map((c) => new URL(c.url).pathname.replace('/0/private/', ''))
  return { connector, calls: f.calls, privateCalls }
}

const entry = (over: Record<string, unknown> = {}) => ({ refid: 'R1', time: 1_760_000_000.1234, type: 'deposit', subtype: '', aclass: 'currency', asset: 'ZUSD', amount: '500.0000', fee: '0.0000', balance: '500.0000', ...over })

describe('signing', () => {
  it('matches Kraken’s documented example', () => {
    const sig = krakenSignature('/0/private/AddOrder', '1616492376594', 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25', 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==')
    expect(sig).toBe('4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==')
  })
  it('nonces only go up, even within one millisecond', () => {
    const a = BigInt(nextNonce(1_000))
    const b = BigInt(nextNonce(1_000))
    const c = BigInt(nextNonce(999))
    expect(b > a && c > b).toBe(true)
  })
  it('signs every private call with the key and a fresh nonce', async () => {
    const w = world()
    await w.connector.connect({ apiKey: KEY.apiKey, apiSecret: SECRET })
    const priv = w.calls.filter((c) => c.url.includes('/0/private/'))
    expect(priv.every((c) => c.headers['api-key'] === KEY.apiKey && typeof c.headers['api-sign'] === 'string')).toBe(true)
    const nonces = priv.map((c) => BigInt((c.body as Record<string, string>).nonce!))
    expect(nonces.every((n, i) => i === 0 || n > nonces[i - 1]!)).toBe(true)
  })
})

describe('read-only proof', () => {
  it('a read-only key connects; the probes are exactly the four fixed, non-executing calls', async () => {
    const w = world()
    const r = await w.connector.connect({ apiKey: KEY.apiKey, apiSecret: SECRET })
    expect(r.secret).toEqual(KEY)
    expect(w.privateCalls()).toEqual(['Balance', 'AddOrder', 'WithdrawInfo', 'DepositMethods', 'Earn/Strategies'])
    const add = w.calls.find((c) => c.url.endsWith('/AddOrder'))!.body as Record<string, string>
    expect(add).toMatchObject({ validate: 'true', ordertype: 'limit', pair: 'XBTUSD', price: '1', volume: '0.00000001' })
    expect(PROBES.find((p) => p.method === 'AddOrder')!.params.validate).toBe('true')
  })

  const cases: Array<[string, World['over'], RegExp]> = [
    ['can trade (validate accepted)', { AddOrder: ok({ descr: { order: 'buy 0.00000001 XBTUSD @ limit 1' } }) }, /can create orders/],
    ['can trade (refused only for the order itself)', { AddOrder: { json: { error: ['EOrder:Order minimum not met'] } } }, /can create orders/],
    ['can withdraw', { WithdrawInfo: { json: { error: ['EFunding:Unknown withdraw key'] } } }, /can withdraw funds/],
    ['can deposit', { DepositMethods: ok([{ method: 'Bitcoin' }]) }, /can deposit funds/],
    ['can use Earn', { 'Earn/Strategies': ok({ items: [] }) }, /can use Earn/],
  ]
  for (const [name, over, msg] of cases) {
    it(`refused at connect: ${name}`, async () => {
      const w = world({ over })
      const e = await w.connector.connect({ apiKey: KEY.apiKey, apiSecret: SECRET }).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(ConnectorError)
      expect((e as ConnectorError).message).toMatch(msg)
      expect((e as ConnectorError).code).toBe('key_too_strong')
    })
  }

  it('refused at connect: the key can’t read balances', async () => {
    const w = world({ over: { Balance: denied } })
    await expect(w.connector.connect({ apiKey: KEY.apiKey, apiSecret: SECRET })).rejects.toThrow(/missing a permission/)
    expect(w.privateCalls()).toEqual(['Balance'])
  })

  it('a rate limit during the probes is a rate limit, never read as "refused"', async () => {
    const w = world({ over: { WithdrawInfo: { json: { error: ['EAPI:Rate limit exceeded'] } } } })
    const e = (await w.connector.connect({ apiKey: KEY.apiKey, apiSecret: SECRET }).catch((x: unknown) => x)) as ConnectorError
    expect(e.kind).toBe('rate_limited')
  })

  it('every sync re-checks first: a key that gained trading rights stops with key_too_strong before any balance is read', async () => {
    const w = world({ over: { AddOrder: ok({ descr: {} }) } })
    const e = (await runSync(w.connector, conn, null).catch((x: unknown) => x)) as ConnectorError
    expect(e).toBeInstanceOf(ConnectorError)
    expect(e.kind).toBe('auth')
    expect(e.code).toBe('key_too_strong')
    expect(e.forUser).toBe(true)
    expect(e.message).toMatch(/stopped syncing and disconnected Kraken/)
    expect(w.privateCalls()).not.toContain('BalanceEx')
  })

  it('the drawer says read-only keys only, checked', async () => {
    const b = await world().connector.begin()
    expect(b.kind).toBe('api_key')
    expect(JSON.stringify(b)).toContain(KRAKEN_READ_ONLY)
    expect(KRAKEN_READ_ONLY).toContain('refuses any key that can trade, deposit or withdraw')
  })
})

describe('client allowlist', () => {
  it('sends only Balance, BalanceEx and Ledgers through read(); anything else throws before a request', async () => {
    const f = fixtureFetch([])
    const c = new KrakenClient(KEY, { fetch: f.fetch, clock: fakeClock() })
    for (const m of ['AddOrder', 'Withdraw', 'CancelAll', 'DepositAddresses', 'Earn/Allocate', 'TradesHistory']) await expect(c.read(m)).rejects.toThrow(/only reads/)
    expect(f.calls).toEqual([])
  })
})

describe('sync', () => {
  it('cash and crypto balances: a cash account in its currency, crypto as XXX with a dollar-valued holding', async () => {
    const r = await runSync(world().connector, conn, null)
    const accts = r.events.filter((e) => e.type === 'account.upsert')
    expect(accts.map((a) => [a.externalId, (a as { currency: string }).currency, (a as { name: string }).name])).toEqual([
      ['kraken:XXBT', 'XXX', 'Kraken BTC'],
      ['kraken:ZUSD', 'USD', 'Kraken USD'],
    ])
    const snaps = r.events.filter((e): e is BalanceSnapshot => e.type === 'balance.snapshot')
    expect(snaps.find((s) => s.accountExternalId === 'kraken:ZUSD')!.current).toEqual({ minor: 125050, currency: 'USD' })
    const btc = snaps.find((s) => s.accountExternalId === 'kraken:XXBT')!
    expect(btc.holdings![0]).toMatchObject({ ticker: 'BTC', quantity: '0.5000000000', value: { minor: 3_000_000, currency: 'USD' } })
  })

  it('a crypto balance with no dollar price shows without one, and says so', async () => {
    const r = await world({ prices: {} }).connector.sync(conn, null)
    expect(r.warnings?.join(' ')).toMatch(/no dollar price for 1 crypto balance/)
  })

  it('pages the ledger by cursor; cash entries become rows, with fees apart; crypto entries are left out', async () => {
    const w = world({
      ledgerPages: [
        { ledger: { L1: entry(), L2: entry({ type: 'spend', amount: '-100.0000', fee: '1.5000' }), L3: entry({ asset: 'XXBT', amount: '0.0010000000', type: 'receive' }) }, next: 'c1' },
        { ledger: { L4: entry({ type: 'withdrawal', amount: '-50.0000', fee: '0.3500' }), L5: entry({ type: 'staking', amount: '2.0000' }) } },
      ],
    })
    const r = await runSync(w.connector, conn, null)
    const txns = r.events.filter((e): e is TxnUpsert => e.type === 'txn.upsert')
    expect(txns.map((t) => [t.externalId, t.amount.minor, t.categoryHint ?? null])).toEqual([
      ['L1', 50000, null],
      ['L2', -10000, 'CRYPTO_TRADE'],
      ['L2:fee', -150, 'BANK_FEES'],
      ['L4', -5000, null],
      ['L4:fee', -35, 'BANK_FEES'],
      ['L5', 200, 'INCOME_INTEREST_EARNED'],
    ])
    expect(txns.every((t) => t.accountExternalId === 'kraken:ZUSD' && t.status === 'posted')).toBe(true)
    expect(w.privateCalls().filter((m) => m === 'Ledgers')).toHaveLength(2)
  })

  it('the next cycle reads the ledger back to a week before the last one began', async () => {
    const w = world()
    const first = await runSync(w.connector, conn, null)
    await runSync(w.connector, conn, first.cursor)
    const ledgerCalls = w.calls.filter((c) => c.url.endsWith('/Ledgers')).map((c) => c.body as Record<string, string>)
    expect(ledgerCalls[0]!.start).toBeUndefined()
    expect(Number(ledgerCalls.at(-1)!.start)).toBe(Math.floor(Date.parse('2026-10-09T12:00:00Z') / 1000) - 7 * 86_400)
  })

  it('a rate limit is rate_limited, so the scheduler comes back', async () => {
    const e = (await runSync(world({ over: { BalanceEx: { json: { error: ['EAPI:Rate limit exceeded'] } } } }).connector, conn, null).catch((x: unknown) => x)) as ConnectorError
    expect(e.kind).toBe('rate_limited')
  })

  it('an invalid key is auth (reconnect), with our words, not Kraken’s', async () => {
    const e = (await runSync(world({ over: { Balance: { json: { error: ['EAPI:Invalid key'] } } } }).connector, conn, null).catch((x: unknown) => x)) as ConnectorError
    expect(e.kind).toBe('auth')
    expect(e.message).toMatch(/doesn’t accept this API key/)
  })
})

describe('mapping', () => {
  it('Kraken asset names', () => {
    expect(parseAsset('ZUSD')).toMatchObject({ code: 'USD', fiat: true })
    expect(parseAsset('XXBT')).toMatchObject({ code: 'BTC', fiat: false })
    expect(parseAsset('XXDG')).toMatchObject({ code: 'DOGE', fiat: false })
    expect(parseAsset('USDT.F')).toMatchObject({ code: 'USDT', suffix: 'F', fiat: false })
    expect(parseAsset('CHF')).toMatchObject({ code: 'CHF', fiat: true })
    expect(parseAsset('SOL.S')).toMatchObject({ code: 'SOL', suffix: 'S', fiat: false })
  })
  it('a zero-amount cash entry with only a fee is just the fee row', () => {
    const out = mapLedger('L9', entry({ amount: '0.0000', fee: '2.0000' }), 'c', 'r') as NormalizedEvent[]
    expect(out.map((e) => e.externalId)).toEqual(['L9:fee'])
  })
})
