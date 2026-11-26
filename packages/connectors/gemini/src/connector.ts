// Gemini connector: an exchange account's balances, fiat transfers and fiat-pair trades, read-only, through an
// account-level API key with the Auditor role and nothing else.
//
// The read-only proof (Lead's rule, 2026-11-13: hosted takes an exchange key only when it's proven read-only):
// POST /v1/roles must say isAuditor and none of isTrader, isFundManager, isAccountAdmin. Gemini: "The Auditor role is
// read-only and cannot be combined with other roles" (developer.gemini.com/roles). Checked at connect, and again at
// the start of every sync call: a key that gained a role is refused with code 'key_too_strong', and the server stops
// the connection and drops the key.
//
// Master keys (master-…, what a Gemini group account issues): accepted only when /v1/roles answers isAuditor true and
// isTrader, isFundManager and isAccountAdmin each exactly false. A missing or non-boolean field is refused. Gemini's
// docs show a master key's roles answer carrying counterparty_id and isAccountAdmin, so those are allowed there and
// still refused on an account- key. A master key lists the group's open exchange subaccounts (POST /v1/account/list)
// at the start of each run, sends `account` on every call ("Required for Master API keys"), and syncs each
// subaccount as its own set of accounts ("Gemini <subaccount> USD"). It reads the whole group.
//
// A sync cycle:
//   accounts   POST /v1/notionalbalances/usd: one account and snapshot per currency held (or held before).
//   transfers  POST /v2/transfers, walked forward by timestamp (50 a page, 1 request per 5 s, Gemini's limit), from a
//              week before the last cycle's newest, so pending ones are re-read and upserted under the same id.
//   trades     POST /v1/mytrades per spot pair quoted in fiat, walked forward by timestamp (500 a page), as Gemini's
//              docs describe. Trades carry no symbol, so each pair is its own walk. All fiat pairs are scanned once a
//              day; between, only pairs whose base is held, was held, or has traded.
//
// Sign-in first (when GEMINI_CLIENT_ID/SECRET exist): Gemini's OAuth with exactly account:read, balances:read and
// history:read (developer.gemini.com/authentication/oauth). None of them can trade, deposit or withdraw: those are
// separate scopes (orders:create, crypto:send, banks:create, addresses:create, clearing:create). The read-only proof
// is the grant itself: the token response's `scope` must name only those three, at connect and on every refresh (a
// grant's scopes are fixed for its life; widening them needs a new sign-in). A grant that names anything else, or no
// scope at all, is refused. Refresh tokens are one-time use, so each new pair is saved before any read. The OAuth scope
// chart doesn't list /v1/roles or /v1/account/list, so a sign-in reads the one account it was granted, with no
// `account` parameter. A pasted key stays the alternative.

import type { ConnectBegin, ConnectionRef, Connector, ConnectorDescription, ConnectorHealth, NormalizedEvent, SyncResult } from '@agfn/contracts'
import { ConnectorError, cursorCodec, healthFromError, HttpClient, isRecord, isoTimestamp, OAuthClient, requireSecret, str, systemClock, type Clock, type ConnectorDeps, type OAuthTokens } from '@agfn/connector-sdk'
import { classifyGeminiError, GEMINI_KEY_REJECTED_CONNECT, GEMINI_KEY_REJECTED_SYNC, GeminiClient, PROVIDER, type GeminiAuth, type GeminiKey } from './client.ts'
import { fiatPair, isFiat, mapAccount, mapBalance, mapTrade, mapTransfer, type GeminiBalance, type GeminiSub, type GeminiTrade, type GeminiTransfer } from './map.ts'

/** A pasted key (no `kind`, as stored before sign-in existed), or a sign-in's tokens. */
export type GeminiSecret = GeminiKey | { kind: 'oauth'; tokens: OAuthTokens }

/** Gemini sign-in's production host; staging sets GEMINI_OAUTH_BASE=https://exchange.sandbox.gemini.com. */
export const OAUTH_BASE = 'https://exchange.gemini.com'
/** The only scopes Aggregate asks for, and the only ones a grant may carry. */
export const GEMINI_SCOPES = ['account:read', 'balances:read', 'history:read'] as const
export const GEMINI_SCOPE_TOO_WIDE =
  'Gemini granted Aggregate more than read access, so it wasn’t saved. Aggregate only reads: connect again and approve only account, balances and history read access.'
export const GEMINI_SCOPE_UNCLEAR = 'Gemini didn’t say what access it granted, so Aggregate didn’t save the sign-in. Connect again.'
export const GEMINI_SCOPE_MISSING = 'Gemini granted Aggregate less than it needs to read balances and history. Connect again and approve all three read permissions.'
export const GEMINI_GRANT_WIDENED =
  'Gemini’s sign-in for Aggregate now carries more than read access, so Aggregate stopped and disconnected it. Your data stays. Connect again to keep syncing.'

/** What a grant's scope string allows: ok, too wide (any scope beyond the three), missing one, or unclear (absent). */
export function scopeVerdict(scope: string | undefined): 'ok' | 'too_wide' | 'missing' | 'unclear' {
  if (typeof scope !== 'string' || !scope.trim()) return 'unclear'
  const granted = scope.split(/[\s,+]+/).filter(Boolean)
  if (granted.some((x) => !(GEMINI_SCOPES as readonly string[]).includes(x))) return 'too_wide'
  return GEMINI_SCOPES.every((x) => granted.includes(x)) ? 'ok' : 'missing'
}

export interface GeminiRoles {
  isAuditor?: boolean
  isTrader?: boolean
  isFundManager?: boolean
  isAccountAdmin?: boolean
  counterparty_id?: string
}

export const GEMINI_KEY_TOO_STRONG =
  'This Gemini API key can trade, deposit or withdraw. Aggregate only reads: make a key with the Auditor role only (exchange.gemini.com/settings/api → Create API key → change the role from Trader to Auditor) and paste that one.'
export const GEMINI_KEY_GAINED_RIGHTS =
  'This Gemini API key gained trading or transfer rights, so Aggregate stopped and disconnected it. Your data stays. To keep syncing, make a new key with the Auditor role only and connect again.'
export const GEMINI_NOT_AUDITOR = 'This Gemini API key doesn’t have the Auditor role. Make a key with the Auditor role only and paste that one.'
export const GEMINI_MASTER_KEY = 'Gemini answered as if this were a master key, but it doesn’t start with “master-”. Make a key with the Auditor role only and paste that one.'
export const GEMINI_ROLES_UNCLEAR = 'Aggregate couldn’t confirm this Gemini key has the Auditor role and nothing else, so it wasn’t saved. Make a key with the Auditor role only and try again.'
export const GEMINI_NO_SUBACCOUNTS = 'Gemini didn’t list any open exchange accounts for this master key, so there’s nothing to read. Check the key belongs to the right group.'
export const READ_ONLY_PERMISSIONS = 'Read-only keys only. Aggregate checks the key’s permissions and refuses any key that can trade, deposit or withdraw.'

export type KeyLevel = 'account' | 'master'
export const keyLevel = (apiKey: string): KeyLevel => (apiKey.startsWith('master-') ? 'master' : 'account')

/**
 * The roles a key may have here: Auditor, alone. An account- key keeps the original rule (any master-only field
 * refuses it). A master- key must answer every role flag as an exact boolean: Auditor true, the rest false.
 */
export function rolesVerdict(r: unknown, level: KeyLevel = 'account'): 'ok' | 'too_strong' | 'not_auditor' | 'master' | 'unclear' {
  if (!isRecord(r)) return level === 'master' ? 'unclear' : 'not_auditor'
  if (level === 'master') {
    if (r.isTrader === true || r.isFundManager === true || r.isAccountAdmin === true) return 'too_strong'
    if (r.isTrader !== false || r.isFundManager !== false || r.isAccountAdmin !== false || typeof r.isAuditor !== 'boolean') return 'unclear'
    return r.isAuditor ? 'ok' : 'not_auditor'
  }
  const roles = r as GeminiRoles
  if (roles.isTrader === true || roles.isFundManager === true || roles.isAccountAdmin === true) return 'too_strong'
  if (roles.counterparty_id !== undefined || roles.isAccountAdmin !== undefined) return 'master'
  return roles.isAuditor === true ? 'ok' : 'not_auditor'
}

interface GeminiCursor {
  stage: 'accounts' | 'transfers' | 'trades'
  /** Pairs walked this cycle: "btcusd". */
  pairs: string[]
  idx: number
  /** Next /v2/transfers timestamp (ms). */
  tmark: number
  /** Newest transfer seen (ms), for the next cycle's start. */
  tnewest: number
  /** Last /v2/transfers request (ms): Gemini allows one per 5 s. */
  tlast: number
  /** Per pair: the next /v1/mytrades timestamp (ms). Kept across cycles. */
  marks: Record<string, number>
  /** Currencies this connection has sent (an emptied balance still gets its zero). */
  seen: string[]
  /** When all fiat pairs were last scanned (ms). */
  full: number
  started: string
}

const isCursor = (v: unknown): v is GeminiCursor =>
  isRecord(v) && (v.stage === 'accounts' || v.stage === 'transfers' || v.stage === 'trades') && Array.isArray(v.pairs) && typeof v.idx === 'number' && typeof v.tmark === 'number' && isRecord(v.marks) && Array.isArray(v.seen) && typeof v.full === 'number'
const isKeySecret = (v: unknown): v is GeminiKey => isRecord(v) && typeof v.apiKey === 'string' && typeof v.apiSecret === 'string'
const isOAuthSecret = (v: unknown): v is { kind: 'oauth'; tokens: OAuthTokens } => isRecord(v) && v.kind === 'oauth' && isRecord(v.tokens) && typeof v.tokens.accessToken === 'string'
const isSecret = (v: unknown): v is GeminiSecret => isKeySecret(v) || isOAuthSecret(v)

/** A master key's run: which subaccounts, which one is being read, and each one's own cursor. */
interface MasterCursor {
  subs: GeminiSub[]
  si: number
  running: boolean
  per: Record<string, GeminiCursor>
}
const isSub = (v: unknown): v is GeminiSub => isRecord(v) && typeof v.account === 'string' && typeof v.name === 'string'
const isMasterCursor = (v: unknown): v is MasterCursor =>
  isRecord(v) && Array.isArray(v.subs) && v.subs.every(isSub) && typeof v.si === 'number' && typeof v.running === 'boolean' && isRecord(v.per) && Object.values(v.per).every(isCursor)

export const MAPPING_VERSION = 1
const codec = cursorCodec<GeminiCursor>(PROVIDER, MAPPING_VERSION, isCursor)
const mcodec = cursorCodec<MasterCursor>(PROVIDER, MAPPING_VERSION, isMasterCursor)
const SUB_NAME = /^[a-z0-9][a-z0-9-]{0,99}$/

/** The calls a page makes: the client itself, or one scoped to a subaccount (adds `account` to every private call). */
type Caller = Pick<GeminiClient, 'call' | 'get'>
const scoped = (c: GeminiClient, sub: GeminiSub): Caller => ({
  call: <T,>(path: string, params: Record<string, unknown> = {}) => c.call<T>(path, { ...params, account: sub.account }),
  get: <T,>(path: string) => c.get<T>(path),
})
interface Page {
  events: NormalizedEvent[]
  next: GeminiCursor
  hasMore: boolean
}
const DAY = 86_400_000
const TRANSFER_PAGE = 50
const TRADE_PAGE = 500
const TRANSFER_GAP_MS = 5_000
const unreadable = () => new ConnectorError('transient', 'Gemini sent a response Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })

export interface GeminiOptions {
  apiBase?: string
  /** Aggregate's Gemini OAuth app. Without it, a pasted key is the only way in. */
  oauth?: { clientId: string; clientSecret: string; redirectUri: string }
  /** Sign-in host (default exchange.gemini.com). */
  oauthBase?: string
}

export interface GeminiConnector extends Connector {
  begin(ctx?: { state: string }): Promise<ConnectBegin>
  authorizationUrl(state: string): string
}

export function createGeminiConnector(opts: GeminiOptions, deps: ConnectorDeps): GeminiConnector {
  const clock: Clock = deps.clock ?? systemClock
  const oauthBase = opts.oauthBase ?? OAUTH_BASE
  const oauth = opts.oauth
    ? new OAuthClient({
        provider: PROVIDER,
        authorizeUrl: `${oauthBase}/auth`,
        tokenUrl: `${oauthBase}/auth/token`,
        clientId: opts.oauth.clientId,
        clientSecret: opts.oauth.clientSecret,
        redirectUri: opts.oauth.redirectUri,
        scopes: [...GEMINI_SCOPES],
        // "A comma separated list of scopes"; token requests as the docs' JSON examples, secret in the body.
        scopeSeparator: ',',
        clientAuth: 'body',
        tokenBody: 'json',
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        clock,
      })
    : undefined
  const authOf = (s: GeminiSecret): GeminiAuth => (isOAuthSecret(s) ? { accessToken: s.tokens.accessToken } : s)
  const client = (s: GeminiSecret | null) => new GeminiClient(s ? authOf(s) : null, deps, opts.apiBase)

  /** A grant must name exactly the three read scopes. `at` decides the error: refuse at connect, drop at sync. */
  function checkGrant(tokens: OAuthTokens, at: 'connect' | 'sync'): void {
    const v = scopeVerdict(tokens.scope)
    if (v === 'ok') return
    if (at === 'connect') throw new ConnectorError('invalid_input', v === 'too_wide' ? GEMINI_SCOPE_TOO_WIDE : v === 'missing' ? GEMINI_SCOPE_MISSING : GEMINI_SCOPE_UNCLEAR, { provider: PROVIDER, forUser: true })
    if (v === 'too_wide') throw new ConnectorError('auth', GEMINI_GRANT_WIDENED, { provider: PROVIDER, code: 'key_too_strong', forUser: true })
    throw new ConnectorError('auth', v === 'missing' ? GEMINI_SCOPE_MISSING : GEMINI_SCOPE_UNCLEAR, { provider: PROVIDER, forUser: true })
  }

  /** A sign-in near expiry is refreshed; the new grant is checked again. */
  async function fresh(sec: GeminiSecret): Promise<{ sec: GeminiSecret; renewed?: GeminiSecret }> {
    if (!isOAuthSecret(sec)) return { sec }
    if (!oauth) throw new ConnectorError('auth', 'Gemini sign-in isn’t set up on this server any more. Reconnect Gemini with an API key.', { provider: PROVIDER, forUser: true })
    const { tokens, refreshed } = await oauth.ensureFresh(sec.tokens, 5 * 60_000)
    checkGrant(tokens, 'sync')
    if (!refreshed) return { sec }
    const renewed: GeminiSecret = { kind: 'oauth', tokens }
    return { sec: renewed, renewed }
  }

  const description: ConnectorDescription = {
    key: PROVIDER,
    name: 'Gemini',
    group: 'other',
    provides: ['balances', 'transactions'],
    freshness: 'updates every few hours',
    auth: oauth ? 'oauth' : 'api_key',
    dataVersion: MAPPING_VERSION,
  }

  async function checkAtConnect(c: GeminiClient, level: KeyLevel): Promise<void> {
    const v = rolesVerdict(await c.call('/v1/roles'), level)
    if (v === 'unclear') throw new ConnectorError('invalid_input', GEMINI_ROLES_UNCLEAR, { provider: PROVIDER, forUser: true })
    if (v === 'too_strong') throw new ConnectorError('invalid_input', GEMINI_KEY_TOO_STRONG, { provider: PROVIDER, forUser: true })
    if (v === 'master') throw new ConnectorError('invalid_input', GEMINI_MASTER_KEY, { provider: PROVIDER, forUser: true })
    if (v === 'not_auditor') throw new ConnectorError('invalid_input', GEMINI_NOT_AUDITOR, { provider: PROVIDER, forUser: true })
  }

  /** Before any read in a sync: a key that gained a role stops here, and the server drops it. */
  async function checkBeforeSync(c: GeminiClient, level: KeyLevel): Promise<void> {
    const v = rolesVerdict(await c.call('/v1/roles'), level)
    if (v === 'unclear') throw new ConnectorError('transient', 'Aggregate couldn’t confirm the Gemini key still has only the Auditor role, so this sync stopped. No totals were changed.', { provider: PROVIDER })
    if (v === 'too_strong' || v === 'master') throw new ConnectorError('auth', GEMINI_KEY_GAINED_RIGHTS, { provider: PROVIDER, code: 'key_too_strong', forUser: true })
    if (v === 'not_auditor') throw new ConnectorError('auth', GEMINI_NOT_AUDITOR, { provider: PROVIDER, forUser: true })
  }

  /** The group's open exchange subaccounts, newest first, up to 500 a page (older pages by creation time). */
  async function listSubs(c: GeminiClient): Promise<GeminiSub[]> {
    const out: GeminiSub[] = []
    let before: number | undefined
    for (let page = 0; page < 20; page++) {
      const list = await c.call<unknown>('/v1/account/list', { limit_accounts: 500, ...(before !== undefined ? { timestamp: before } : {}) })
      if (!Array.isArray(list)) throw unreadable()
      let oldest = Infinity
      for (const a of list) {
        if (!isRecord(a) || typeof a.account !== 'string' || !SUB_NAME.test(a.account) || typeof a.created !== 'number') throw unreadable()
        oldest = Math.min(oldest, a.created)
        if (a.type !== 'exchange' || a.status !== 'open' || out.some((x) => x.account === a.account)) continue
        out.push({ account: a.account, name: (typeof a.name === 'string' && a.name.trim() ? a.name.trim() : a.account).slice(0, 80) })
      }
      if (list.length < 500) break
      before = oldest - 1
    }
    return out.sort((x, y) => x.account.localeCompare(y.account))
  }

  async function accountsPage(conn: ConnectionRef, c: Caller, prev: GeminiCursor | null, sub?: GeminiSub): Promise<Page> {
    const nowMs = clock.now()
    const at = isoTimestamp(nowMs)
    const list = await c.call<unknown>('/v1/notionalbalances/usd')
    if (!Array.isArray(list)) throw unreadable()
    const key = (id: string) => (sub ? `${sub.account}/${id}` : id)
    const seen = new Set(prev?.seen ?? [])
    const events: NormalizedEvent[] = []
    const held = new Set<string>()
    for (const raw of list) {
      if (!isRecord(raw) || typeof raw.currency !== 'string' || typeof raw.amount !== 'string') throw unreadable()
      const b = raw as unknown as GeminiBalance
      const code = b.currency.toUpperCase()
      const zero = !/[1-9]/.test(b.amount)
      if (zero && !seen.has(code) && !isFiat(code)) continue
      const rawRef = await deps.raw.put(conn.id, 'gemini.balance', key(code), b)
      events.push(mapAccount(b, conn.id, rawRef, sub), mapBalance(b, conn.id, rawRef, at, sub))
      seen.add(code)
      if (!zero) held.add(code.toLowerCase())
    }
    // An emptied balance Gemini no longer lists still gets its zero.
    for (const code of seen) {
      if (list.some((b) => isRecord(b) && String(b.currency).toUpperCase() === code)) continue
      const zero: GeminiBalance = { currency: code, amount: '0', amountNotional: '0' }
      events.push(mapBalance(zero, conn.id, await deps.raw.put(conn.id, 'gemini.balance', key(code), zero), at, sub))
    }
    const marks = prev?.marks ?? {}
    const fullDue = !prev || nowMs - prev.full >= DAY
    let pairs: string[]
    if (fullDue) {
      const symbols = await c.get<unknown>('/v1/symbols')
      if (!Array.isArray(symbols)) throw unreadable()
      pairs = symbols.filter((s): s is string => typeof s === 'string' && fiatPair(s) !== undefined).sort()
    } else {
      const bases = new Set([...seen].map((x) => x.toLowerCase()))
      pairs = [...new Set([...Object.keys(marks), ...(prev?.pairs ?? [])])].filter((p) => {
        const fp = fiatPair(p)
        return fp && (bases.has(fp[0]) || held.has(fp[0]) || p in marks)
      }).sort()
    }
    const tmark = prev ? Math.max(0, prev.tnewest - 7 * DAY) : 0
    const next: GeminiCursor = { stage: 'transfers', pairs, idx: 0, tmark, tnewest: prev?.tnewest ?? 0, tlast: prev?.tlast ?? 0, marks, seen: [...seen].sort(), full: fullDue ? nowMs : prev!.full, started: at }
    return { events, next, hasMore: true }
  }

  async function transfersPage(conn: ConnectionRef, c: Caller, s: GeminiCursor, sub?: GeminiSub): Promise<Page> {
    const wait = s.tlast + TRANSFER_GAP_MS - clock.now()
    if (wait > 0) await clock.sleep(wait)
    const list = await c.call<unknown>('/v2/transfers', { timestamp: s.tmark, limit_transfers: TRANSFER_PAGE })
    const tlast = clock.now()
    if (!Array.isArray(list)) throw unreadable()
    const events: NormalizedEvent[] = []
    let newest = s.tnewest
    let top = -1
    for (const raw of list) {
      if (!isRecord(raw) || typeof raw.eid !== 'number' || typeof raw.timestampms !== 'number') throw unreadable()
      const t = raw as unknown as GeminiTransfer
      top = Math.max(top, t.timestampms)
      if (t.status === 'Complete' || t.status === 'Advanced') newest = Math.max(newest, t.timestampms)
      const ev = mapTransfer(t, conn.id, await deps.raw.put(conn.id, 'gemini.transfer', sub ? `${sub.account}/${t.eid}` : String(t.eid), t), sub)
      if (ev) events.push(ev)
    }
    if (list.length >= TRANSFER_PAGE && top >= s.tmark) return { events, next: { ...s, tmark: top + 1, tnewest: newest, tlast }, hasMore: true }
    return { events, next: { ...s, stage: 'trades', idx: 0, tnewest: newest, tlast }, hasMore: true }
  }

  async function tradesPage(conn: ConnectionRef, c: Caller, s: GeminiCursor, sub?: GeminiSub): Promise<Page> {
    const pair = s.pairs[s.idx]
    const done = (events: NormalizedEvent[], marks: Record<string, number>): Page => ({
      events,
      next: { ...s, stage: 'accounts', pairs: s.pairs, idx: 0, marks },
      hasMore: false,
    })
    if (pair === undefined) return done([], s.marks)
    const fp = fiatPair(pair)!
    const from = s.marks[pair] ?? 0
    const list = await c.call<unknown>('/v1/mytrades', { symbol: pair, timestamp: from, limit_trades: TRADE_PAGE })
    if (!Array.isArray(list)) throw unreadable()
    const events: NormalizedEvent[] = []
    let top = from - 1
    for (const raw of list) {
      if (!isRecord(raw) || typeof raw.tid !== 'number' || typeof raw.timestampms !== 'number' || typeof raw.price !== 'string' || typeof raw.amount !== 'string') throw unreadable()
      const t = raw as unknown as GeminiTrade
      top = Math.max(top, t.timestampms)
      const ev = mapTrade(t, fp[0], fp[1], conn.id, await deps.raw.put(conn.id, 'gemini.trade', sub ? `${sub.account}/${t.tid}` : String(t.tid), { symbol: pair, ...t }), sub)
      if (ev) events.push(ev)
    }
    const marks = { ...s.marks }
    // A pair never traded leaves no mark, so the daily scan stays the only thing that reads it.
    if (list.length) marks[pair] = top + 1
    if (list.length >= TRADE_PAGE) return { events, next: { ...s, marks }, hasMore: true }
    if (s.idx + 1 >= s.pairs.length) return done(events, marks)
    return { events, next: { ...s, idx: s.idx + 1, marks }, hasMore: true }
  }

  function page(conn: ConnectionRef, c: Caller, s: GeminiCursor | null, sub?: GeminiSub): Promise<Page> {
    if (!s || s.stage === 'accounts') return accountsPage(conn, c, s, sub)
    if (s.stage === 'transfers') return transfersPage(conn, c, s, sub)
    return tradesPage(conn, c, s, sub)
  }

  /** A master key: each subaccount in turn, each with its own cursor; the list is re-read at the start of every run. */
  async function masterPage(conn: ConnectionRef, c: GeminiClient, cursor: string | null): Promise<SyncResult> {
    let m = mcodec.decode(cursor) ?? { subs: [], si: 0, running: false, per: {} }
    if (!m.running) m = { ...m, subs: await listSubs(c), si: 0, running: true }
    const sub = m.subs[m.si]
    if (!sub) return { events: [], cursor: mcodec.encode({ ...m, si: 0, running: false }), hasMore: false }
    const r = await page(conn, scoped(c, sub), m.per[sub.account] ?? null, sub)
    const per = { ...m.per, [sub.account]: r.next }
    if (r.hasMore) return { events: r.events, cursor: mcodec.encode({ ...m, per }), hasMore: true }
    if (m.si + 1 >= m.subs.length) return { events: r.events, cursor: mcodec.encode({ ...m, per, si: 0, running: false }), hasMore: false }
    return { events: r.events, cursor: mcodec.encode({ ...m, per, si: m.si + 1 }), hasMore: true }
  }

  async function connectKey(secret: GeminiKey): Promise<{ secret: GeminiSecret; config: Record<string, unknown> }> {
    const c = client(secret)
    const level = keyLevel(secret.apiKey)
    await checkAtConnect(c, level)
    if (level === 'master') {
      const subs = await listSubs(c)
      if (!subs.length) throw new ConnectorError('invalid_input', GEMINI_NO_SUBACCOUNTS, { provider: PROVIDER, forUser: true })
      await scoped(c, subs[0]!).call('/v1/notionalbalances/usd')
      return { secret, config: { displayName: 'Gemini', subaccounts: subs.length } }
    }
    // One read, so a key that can't see balances fails here rather than on the first sync.
    await c.call('/v1/notionalbalances/usd')
    return { secret, config: { displayName: 'Gemini' } }
  }

  return {
    describe: () => description,

    authorizationUrl(state) {
      if (!oauth) throw new ConnectorError('invalid_input', 'Gemini sign-in is not configured on this server', { provider: PROVIDER })
      return oauth.authorizationUrl({ state })
    },

    async begin(ctx) {
      if (oauth && ctx) return { kind: 'oauth', url: oauth.authorizationUrl({ state: ctx.state }) }
      return {
        kind: 'api_key',
        label: 'Gemini API key (Auditor role only)',
        helpUrl: 'https://exchange.gemini.com/settings/api',
        placeholder: '',
        steps: [
          'In Gemini, open Settings → API → Create API key. Choose this account if Gemini offers it; a group account’s master key works too, and lets Aggregate read every subaccount in the group.',
          'Change the role from Trader to Auditor, and choose “Time-based nonce”.',
          'Copy the API key and the API secret it shows once, and paste both here.',
        ],
        permissions: [READ_ONLY_PERMISSIONS, 'Auditor role: balances, deposits and withdrawals, and past trades.'],
        fields: [
          { name: 'apiKey', label: 'API key', placeholder: 'account-… or master-…' },
          { name: 'apiSecret', label: 'API secret', secret: true },
        ],
      }
    },

    async connect(input) {
      const code = str(input.code)
      if (code) {
        if (!oauth) throw new ConnectorError('invalid_input', 'Gemini sign-in is not configured on this server', { provider: PROVIDER })
        const tokens = await oauth.exchangeCode(code)
        checkGrant(tokens, 'connect')
        if (!tokens.refreshToken) throw new ConnectorError('permanent', 'Gemini did not return a refresh token', { provider: PROVIDER })
        const secret: GeminiSecret = { kind: 'oauth', tokens }
        // One read, so a grant that can't see balances fails here rather than on the first sync.
        await client(secret).call('/v1/notionalbalances/usd')
        return { secret, config: { displayName: 'Gemini', auth: 'oauth' } }
      }
      const apiKey = str(input.apiKey)?.trim()
      const apiSecret = str(input.apiSecret)?.trim()
      if (!apiKey || !apiSecret || /\s/.test(apiKey) || /\s/.test(apiSecret)) throw new ConnectorError('invalid_input', 'Paste the Gemini API key and its secret.', { provider: PROVIDER, forUser: true })
      const secret: GeminiSecret = { apiKey, apiSecret }
      try {
        return await connectKey(secret)
      } catch (e) {
        // At connect the key never worked here, so "no longer accepts" would mislead.
        if (e instanceof ConnectorError && e.message === GEMINI_KEY_REJECTED_SYNC) throw new ConnectorError('auth', GEMINI_KEY_REJECTED_CONNECT, { provider: PROVIDER, ...(e.status !== undefined ? { status: e.status } : {}), ...(e.code ? { code: e.code } : {}), forUser: true })
        throw e
      }
    },

    async sync(conn, cursor) {
      const stored = requireSecret(PROVIDER, conn.secret, isSecret)
      if (isOAuthSecret(stored)) {
        const { sec, renewed } = await fresh(stored)
        // Refresh tokens are one-time use: keep the new pair before any read can fail and strand it.
        if (renewed) await deps.saveSecret?.(conn.id, renewed)
        const r = await page(conn, client(sec), codec.decode(cursor))
        return { events: r.events, cursor: codec.encode(r.next), hasMore: r.hasMore, ...(renewed ? { updatedSecret: renewed } : {}) }
      }
      const sec = stored
      const c = client(sec)
      const level = keyLevel(sec.apiKey)
      await checkBeforeSync(c, level)
      if (level === 'master') return masterPage(conn, c, cursor)
      const r = await page(conn, c, codec.decode(cursor))
      return { events: r.events, cursor: codec.encode(r.next), hasMore: r.hasMore }
    },

    async health(conn): Promise<ConnectorHealth> {
      try {
        const sec = requireSecret(PROVIDER, conn.secret, isSecret)
        if (isOAuthSecret(sec)) {
          const v = scopeVerdict(sec.tokens.scope)
          if (v !== 'ok') return { status: 'error', message: v === 'too_wide' ? GEMINI_GRANT_WIDENED : GEMINI_SCOPE_UNCLEAR }
          // Never refreshes here: the new refresh token would have nowhere to go. It renews on the next sync.
          if (sec.tokens.expiresAt !== undefined && sec.tokens.expiresAt <= clock.now()) return { status: 'ok', message: 'The access token renews on the next sync.' }
          await client(sec).call('/v1/notionalbalances/usd')
          return { status: 'ok' }
        }
        const v = rolesVerdict(await client(sec).call('/v1/roles'), keyLevel(sec.apiKey))
        if (v !== 'ok') return { status: 'error', message: v === 'not_auditor' ? GEMINI_NOT_AUDITOR : GEMINI_KEY_GAINED_RIGHTS }
        return { status: 'ok' }
      } catch (e) {
        return healthFromError(e)
      }
    },

    /** Sign-in: revoke the grant at Gemini (RFC 7009, /auth/token/revoke). A key is the person's: they delete it in Gemini. */
    async disconnect(conn) {
      const sec = requireSecret(PROVIDER, conn.secret, isSecret)
      if (isOAuthSecret(sec) && opts.oauth) {
        const http = new HttpClient({ provider: PROVIDER, baseUrl: oauthBase, ...(deps.fetch ? { fetch: deps.fetch } : {}), clock, classifyError: (i) => classifyGeminiError(i, true) })
        await http.request({
          method: 'POST',
          path: `${oauthBase}/auth/token/revoke`,
          json: { client_id: opts.oauth.clientId, client_secret: opts.oauth.clientSecret, token: sec.tokens.refreshToken ?? sec.tokens.accessToken },
          idempotent: true,
        })
        return
      }
      throw new ConnectorError('permanent', 'Aggregate stopped syncing Gemini. To remove its access too, delete the API key in Gemini (Settings → API).', { provider: PROVIDER, forUser: true })
    },
  }
}
