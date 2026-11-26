// Binance.US connector: the USD balance, crypto balances (with their dollar value) and trades on USD pairs, read-only.
//
// KEY CHECK (Lead's rule, 2026-11-13: an exchange key is taken only when it's proven read-only). Built to
// docs.binance.us; it fails closed either way the account flags turn out:
//   1. GET /api/v3/account must answer with canTrade === false AND canWithdraw === false. The docs describe this call
//      only as "current account information"; they don't say these fields reflect the key's own restrictions rather
//      than the account's. If they're account-level, false means nothing on the account can withdraw or trade; if
//      key-level, the key can't. A read-only key on an account with them on is refused: a safe false refusal.
//   2. POST /api/v3/order/test (validated, "does not send it into the matching engine") with a quantity below every
//      pair's minimum. Only Binance's -2015 ("Invalid API-key, IP, or permissions for action") counts as "this key
//      can't trade". A success means it can. Any other answer, or no answer, is unknown, and unknown is refused. That
//      -2015 is what a no-trade key gets comes from the docs' error table; it hasn't been seen against a real key.
// Checked at connect, and at the start of every sync run (its first page). A key that can trade or withdraw is
// refused at connect; at sync it's stopped with code 'key_too_strong' and the server drops the stored key and keeps
// the data. Self-hosted runs the same checks. Hosted offers it as Beta behind AGFN_OFFER_BINANCEUS. Every check
// outcome is logged (codes only, never the key) so false refusals show up.
//
// A sync run:
//   accounts  GET /api/v3/account (from the check) + GET /api/v3/ticker/price: one account and snapshot per asset held
//             (or held before), crypto valued at its <ASSET>USD price. Once a day, GET /api/v3/exchangeInfo for the
//             USD pairs.
//   trades    GET /api/v3/myTrades per USD pair whose base is held, was held, or has traded, walked forward by trade
//             id (1,000 a page).

import type { ConnectBegin, ConnectionRef, Connector, ConnectorDescription, ConnectorHealth, NormalizedEvent, SyncResult } from '@agfn/contracts'
import { ConnectorError, consoleKeyCheckLog, cursorCodec, healthFromError, isRecord, isoTimestamp, requireSecret, str, systemClock, type Clock, type ConnectorDeps, type KeyCheckLog, type KeyCheckStep } from '@agfn/connector-sdk'
import { BinanceUsClient, PROVIDER, type BinanceUsKey } from './client.ts'
import { FIAT, isZero, mapAccount, mapBalance, mapTrade, total, usdBase, type BinanceUsBalance, type BinanceUsTrade } from './map.ts'

export type BinanceUsSecret = BinanceUsKey

export const BNUS_KEY_TOO_STRONG =
  'This Binance.US API key can trade or withdraw. Aggregate only reads: in Binance.US, open API Management → Edit restrictions, leave “Enable Spot Trading” and withdrawals off, and paste that key.'
export const BNUS_KEY_GAINED_RIGHTS =
  'This Binance.US API key gained trading or withdrawal rights, so Aggregate stopped and disconnected it. Your data stays. To keep syncing, make a read-only key and connect again.'
export const BNUS_KEY_CANNOT_READ = 'Binance.US didn’t let this key read your account. Check the key and secret, and that the key isn’t limited to other IP addresses.'
export const BNUS_KEY_UNPROVEN = 'Aggregate couldn’t confirm this Binance.US key is read-only, so it wasn’t saved. Check that trading and withdrawals are off for the key, then try again.'
export const BNUS_SYNC_UNPROVEN = 'Aggregate couldn’t confirm the Binance.US key is still read-only, so this sync stopped. No totals were changed.'
export const READ_ONLY_PERMISSIONS = 'Read-only keys only. Aggregate checks the key with Binance.US and refuses any key that can trade or withdraw.'

/** The order the check asks Binance.US to validate: below every pair's minimum, and never sent to the matching engine. */
export const PROBE_ORDER = { symbol: 'BTCUSD', side: 'BUY', type: 'MARKET', quantity: '0.00000001' } as const

export type KeyAccess = 'read_only' | 'can_trade_or_withdraw' | 'cannot_read' | 'unknown'

/** Step 1 alone: what the account call's flags say. Both must be exactly false. */
export function flagsVerdict(account: unknown): 'ok' | 'too_strong' | 'unknown' {
  if (!isRecord(account)) return 'unknown'
  if (account.canTrade === true || account.canWithdraw === true) return 'too_strong'
  return account.canTrade === false && account.canWithdraw === false ? 'ok' : 'unknown'
}

/** Both steps. Returns the account answer too, so a sync's first page reads balances from it. */
export async function checkBinanceUsKey(c: BinanceUsClient): Promise<{ access: KeyAccess; account?: unknown; steps: KeyCheckStep[] }> {
  const steps: KeyCheckStep[] = []
  const failed = (call: string, e: unknown): KeyCheckStep => ({ call, ...(e instanceof ConnectorError ? { code: e.code ?? e.kind } : { code: 'network' }) })
  let account: unknown
  try {
    account = await c.get('/api/v3/account')
  } catch (e) {
    steps.push(failed('account', e))
    return { access: e instanceof ConnectorError && e.kind === 'auth' ? 'cannot_read' : 'unknown', steps }
  }
  const flags = flagsVerdict(account)
  const a = isRecord(account) ? account : {}
  steps.push({ call: 'account', code: `canTrade=${String(a.canTrade)},canWithdraw=${String(a.canWithdraw)}` })
  if (flags !== 'ok') return { access: flags === 'too_strong' ? 'can_trade_or_withdraw' : 'unknown', account, steps }
  try {
    await c.orderTest({ ...PROBE_ORDER })
    steps.push({ call: 'order_test', code: 'accepted' })
    return { access: 'can_trade_or_withdraw', account, steps }
  } catch (e) {
    steps.push(failed('order_test', e))
    if (e instanceof ConnectorError && e.code === '-2015') return { access: 'read_only', account, steps }
    return { access: 'unknown', account, steps }
  }
}

interface BnusCursor {
  stage: 'accounts' | 'trades'
  pairs: string[]
  idx: number
  /** Per pair: the next myTrades fromId. Kept across runs. */
  marks: Record<string, number>
  /** Assets this connection has sent (an emptied balance still gets its zero). */
  seen: string[]
  /** USD pairs from exchangeInfo, refreshed daily. */
  usdPairs: string[]
  /** When exchangeInfo was last read (ms). */
  full: number
}

const isCursor = (v: unknown): v is BnusCursor =>
  isRecord(v) && (v.stage === 'accounts' || v.stage === 'trades') && Array.isArray(v.pairs) && typeof v.idx === 'number' && isRecord(v.marks) && Array.isArray(v.seen) && Array.isArray(v.usdPairs) && typeof v.full === 'number'
const isSecret = (v: unknown): v is BinanceUsSecret => isRecord(v) && typeof v.apiKey === 'string' && typeof v.apiSecret === 'string'

export const MAPPING_VERSION = 1
const codec = cursorCodec<BnusCursor>(PROVIDER, MAPPING_VERSION, isCursor)
const DAY = 86_400_000
const TRADE_PAGE = 1000
const unreadable = () => new ConnectorError('transient', 'Binance.US sent a response Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })

export interface BinanceUsOptions {
  apiBase?: string
  /** Where each key check's outcome goes (codes only). Default: one console.info line. */
  keyLog?: KeyCheckLog
}

export interface BinanceUsConnector extends Connector {
  begin(): Promise<ConnectBegin>
}

export function createBinanceUsConnector(opts: BinanceUsOptions, deps: ConnectorDeps): BinanceUsConnector {
  const clock: Clock = deps.clock ?? systemClock
  const keyLog = opts.keyLog ?? consoleKeyCheckLog
  const client = (s: BinanceUsSecret | null) => new BinanceUsClient(s, deps, opts.apiBase)

  const description: ConnectorDescription = {
    key: PROVIDER,
    name: 'Binance.US',
    group: 'other',
    provides: ['balances', 'transactions'],
    freshness: 'updates every few hours',
    auth: 'api_key',
    dataVersion: MAPPING_VERSION,
  }

  async function accountsPage(conn: ConnectionRef, c: BinanceUsClient, account: unknown, prev: BnusCursor | null): Promise<SyncResult> {
    const nowMs = clock.now()
    const at = isoTimestamp(nowMs)
    if (!isRecord(account) || !Array.isArray(account.balances)) throw unreadable()
    const prices = await c.publicGet<unknown>('/api/v3/ticker/price')
    if (!Array.isArray(prices)) throw unreadable()
    const usd = new Map<string, string>()
    for (const p of prices) if (isRecord(p) && typeof p.symbol === 'string' && typeof p.price === 'string' && usdBase(p.symbol)) usd.set(usdBase(p.symbol)!, p.price)

    const seen = new Set(prev?.seen ?? [])
    const listed = new Set<string>()
    const held = new Set<string>()
    const events: NormalizedEvent[] = []
    for (const raw of account.balances) {
      if (!isRecord(raw) || typeof raw.asset !== 'string' || typeof raw.free !== 'string' || typeof raw.locked !== 'string') throw unreadable()
      const b = raw as unknown as BinanceUsBalance
      const code = b.asset.toUpperCase()
      const amount = total(b)
      listed.add(code)
      if (isZero(amount) && !seen.has(code) && code !== FIAT) continue
      const rawRef = await deps.raw.put(conn.id, 'binanceus.balance', code, b)
      events.push(mapAccount(code, conn.id, rawRef), mapBalance(code, amount, usd.get(code), conn.id, rawRef, at))
      seen.add(code)
      if (!isZero(amount)) held.add(code)
    }
    for (const code of seen) {
      if (listed.has(code)) continue
      const zero: BinanceUsBalance = { asset: code, free: '0', locked: '0' }
      events.push(mapBalance(code, '0', undefined, conn.id, await deps.raw.put(conn.id, 'binanceus.balance', code, zero), at))
    }

    let usdPairs = prev?.usdPairs ?? []
    let full = prev?.full ?? 0
    if (!prev || nowMs - prev.full >= DAY) {
      const info = await c.publicGet<unknown>('/api/v3/exchangeInfo')
      if (!isRecord(info) || !Array.isArray(info.symbols)) throw unreadable()
      usdPairs = info.symbols
        .filter((s): s is { symbol: string; quoteAsset: string } => isRecord(s) && typeof s.symbol === 'string' && s.quoteAsset === FIAT)
        .map((s) => s.symbol.toUpperCase())
        .sort()
      full = nowMs
    }
    const marks = prev?.marks ?? {}
    const pairs = usdPairs.filter((p) => {
      const base = usdBase(p)!
      return seen.has(base) || held.has(base) || p in marks
    })
    const next: BnusCursor = { stage: 'trades', pairs, idx: 0, marks, seen: [...seen].sort(), usdPairs, full }
    return { events, cursor: codec.encode(next), hasMore: true }
  }

  async function tradesPage(conn: ConnectionRef, c: BinanceUsClient, s: BnusCursor): Promise<SyncResult> {
    const done = (events: NormalizedEvent[], marks: Record<string, number>): SyncResult => ({
      events,
      cursor: codec.encode({ ...s, stage: 'accounts', idx: 0, marks }),
      hasMore: false,
    })
    const pair = s.pairs[s.idx]
    if (pair === undefined) return done([], s.marks)
    const list = await c.get<unknown>('/api/v3/myTrades', { symbol: pair, fromId: s.marks[pair] ?? 0, limit: TRADE_PAGE })
    if (!Array.isArray(list)) throw unreadable()
    const events: NormalizedEvent[] = []
    let top = (s.marks[pair] ?? 0) - 1
    for (const raw of list) {
      if (!isRecord(raw) || typeof raw.id !== 'number' || typeof raw.time !== 'number' || typeof raw.quoteQty !== 'string' || typeof raw.isBuyer !== 'boolean') throw unreadable()
      const t = { ...(raw as unknown as BinanceUsTrade), symbol: pair }
      top = Math.max(top, t.id)
      const ev = mapTrade(t, conn.id, await deps.raw.put(conn.id, 'binanceus.trade', `${pair}:${t.id}`, t))
      if (ev) events.push(ev)
    }
    const marks = { ...s.marks }
    if (list.length) marks[pair] = top + 1
    if (list.length >= TRADE_PAGE) return { events, cursor: codec.encode({ ...s, marks }), hasMore: true }
    if (s.idx + 1 >= s.pairs.length) return done(events, marks)
    return { events, cursor: codec.encode({ ...s, idx: s.idx + 1, marks }), hasMore: true }
  }

  return {
    describe: () => description,

    async begin() {
      return {
        kind: 'api_key',
        label: 'Binance.US API key (read-only)',
        helpUrl: 'https://www.binance.us/settings/api-management',
        placeholder: '',
        steps: [
          'In Binance.US, open your profile → API Management → Create API, and choose a system-generated key.',
          'Under Edit restrictions, leave “Enable Spot Trading” and any withdrawal option off. If Aggregate refuses the key, turn trading and withdrawals off for it and try again.',
          'Copy the API key and the secret key it shows once, and paste both here.',
        ],
        permissions: [READ_ONLY_PERMISSIONS, 'Reads your balances and your trades against US dollars.'],
        fields: [
          { name: 'apiKey', label: 'API key' },
          { name: 'apiSecret', label: 'Secret key', secret: true },
        ],
      }
    },

    async connect(input) {
      const apiKey = str(input.apiKey)?.trim()
      const apiSecret = str(input.apiSecret)?.trim()
      if (!apiKey || !apiSecret || /\s/.test(apiKey) || /\s/.test(apiSecret)) throw new ConnectorError('invalid_input', 'Paste the Binance.US API key and its secret key.', { provider: PROVIDER, forUser: true })
      const secret: BinanceUsSecret = { apiKey, apiSecret }
      const { access, steps } = await checkBinanceUsKey(client(secret))
      keyLog({ provider: PROVIDER, at: 'connect', access, steps })
      if (access === 'can_trade_or_withdraw') throw new ConnectorError('invalid_input', BNUS_KEY_TOO_STRONG, { provider: PROVIDER, forUser: true })
      if (access === 'cannot_read') throw new ConnectorError('invalid_input', BNUS_KEY_CANNOT_READ, { provider: PROVIDER, forUser: true })
      if (access !== 'read_only') throw new ConnectorError('invalid_input', BNUS_KEY_UNPROVEN, { provider: PROVIDER, forUser: true })
      return { secret, config: { displayName: 'Binance.US' } }
    },

    async sync(conn, cursor) {
      const sec = requireSecret(PROVIDER, conn.secret, isSecret)
      const c = client(sec)
      const s = codec.decode(cursor)
      if (s && s.stage === 'trades') return tradesPage(conn, c, s)
      // The first page of a run: the key check, then balances from the same account answer.
      const { access, account, steps } = await checkBinanceUsKey(c)
      keyLog({ provider: PROVIDER, at: 'sync', access, steps })
      if (access === 'can_trade_or_withdraw') throw new ConnectorError('auth', BNUS_KEY_GAINED_RIGHTS, { provider: PROVIDER, code: 'key_too_strong', forUser: true })
      if (access === 'cannot_read') throw new ConnectorError('auth', BNUS_KEY_CANNOT_READ, { provider: PROVIDER, forUser: true })
      if (access !== 'read_only') throw new ConnectorError('transient', BNUS_SYNC_UNPROVEN, { provider: PROVIDER })
      return accountsPage(conn, c, account, s)
    },

    async health(conn): Promise<ConnectorHealth> {
      try {
        const account = await client(requireSecret(PROVIDER, conn.secret, isSecret)).get('/api/v3/account')
        if (flagsVerdict(account) === 'too_strong') return { status: 'error', message: BNUS_KEY_GAINED_RIGHTS }
        return { status: 'ok' }
      } catch (e) {
        return healthFromError(e)
      }
    },

    /** The key is the person's: they delete it in Binance.US. */
    async disconnect() {
      throw new ConnectorError('permanent', 'Aggregate stopped syncing Binance.US. To remove its access too, delete the API key in Binance.US (API Management).', { provider: PROVIDER, forUser: true })
    },
  }
}
