// Kraken spot REST client (api.kraken.com/0), read-only by construction.
//
// Private calls are POSTs signed per docs.kraken.com/api/docs/guides/spot-rest-auth:
//   API-Sign = base64(HMAC-SHA512(base64decode(secret), uriPath + SHA256(nonce + postData)))
// with a nonce that only ever goes up for a key. Kraken answers most errors as HTTP 200 with `error: [...]`.
//
// READ-ONLY BY CONSTRUCTION:
// - `read()` sends only the methods in READS (Balance, BalanceEx, Ledgers). Any other private method throws before a
//   byte leaves.
// - `probe()` is the only other way to reach a private endpoint. It sends four fixed requests, none of which can move
//   money, to prove the key CAN'T do the things that do (the connector refuses the key unless each answers
//   "EGeneral:Permission denied"):
//     AddOrder        validate=true ("validated only, it will not trade in the matching engine"), and a volume below
//                     Kraken's minimum, so even a submitted order would be refused.        → Create & Modify Orders
//     WithdrawInfo    returns fee and limit information for a withdrawal; sends nothing.  → Withdraw Funds
//     DepositMethods  lists deposit methods; creates no address.                          → Deposit Funds
//     Earn/Strategies lists Earn strategies; allocates nothing.                           → Earn
// - Private POSTs are never retried: a retry would repeat a nonce. The scheduler retries the whole page.

import { createHash, createHmac } from 'node:crypto'
import { ConnectorError, HttpClient, isRecord, type ConnectorDeps } from '@agfn/connector-sdk'

export const PROVIDER = 'kraken'
export const API_BASE = 'https://api.kraken.com'

/** The private reads the connector uses. Nothing else private is sent, except probe(). */
export const READS = new Set(['Balance', 'BalanceEx', 'Ledgers'])

/** Kraken's answer to a key without a permission (docs: "EGeneral:Permission denied"). */
export const PERMISSION_DENIED = 'EGeneral:Permission denied'

/** The four probes, fixed. Each must be refused for the key to be accepted. */
export const PROBES = [
  { method: 'AddOrder', right: 'trade', params: { ordertype: 'limit', type: 'buy', volume: '0.00000001', pair: 'XBTUSD', price: '1', validate: 'true' } },
  { method: 'WithdrawInfo', right: 'withdraw', params: { asset: 'XBT', key: 'aggregate-probe', amount: '0.0001' } },
  { method: 'DepositMethods', right: 'deposit', params: { asset: 'XBT' } },
  { method: 'Earn/Strategies', right: 'earn', params: {} },
] as const
export type ProbeRight = (typeof PROBES)[number]['right']

/** API-Sign for a private call (Kraken's documented algorithm). */
export function krakenSignature(uriPath: string, nonce: string, postData: string, secret: string): string {
  const inner = createHash('sha256').update(nonce + postData).digest()
  return createHmac('sha512', Buffer.from(secret, 'base64')).update(uriPath).update(inner).digest('base64')
}

/** Strictly increasing across every key in this process: milliseconds × 1000, bumped when two land in one tick. */
let lastNonce = 0n
export function nextNonce(nowMs: number): string {
  const t = BigInt(Math.floor(nowMs)) * 1000n
  lastNonce = t > lastNonce ? t : lastNonce + 1n
  return lastNonce.toString()
}

/** Written from Kraken's error string. Messages are ours, never Kraken's (an error can echo the request). */
export function classifyKrakenError(errors: string[]): ConnectorError {
  const first = errors[0] ?? 'unknown'
  const opts = { provider: PROVIDER, code: first.slice(0, 80) }
  if (first.startsWith('EAPI:Rate limit') || first.startsWith('EGeneral:Too many requests') || first.startsWith('EService:Throttled')) {
    const at = Number(/Throttled:\s*(\d+)/.exec(first)?.[1])
    const retryAfterMs = Number.isFinite(at) && at > 0 ? Math.max(1000, at * 1000 - Date.now()) : 60_000
    return new ConnectorError('rate_limited', 'Kraken rate limit', { ...opts, retryAfterMs })
  }
  if (first === 'EAPI:Invalid key' || first === 'EAPI:Invalid signature') {
    return new ConnectorError('auth', 'Kraken doesn’t accept this API key any more. Make a new read-only key and connect Kraken again.', { ...opts, forUser: true })
  }
  if (first === PERMISSION_DENIED) {
    return new ConnectorError('auth', 'This Kraken key is missing a permission Aggregate needs: Query Funds and Query Ledger Entries. Make a new read-only key with those and connect again.', { ...opts, forUser: true })
  }
  if (first === 'EAPI:Invalid nonce' || first.startsWith('EService:') || first.startsWith('EGeneral:Temporary lockout')) return new ConnectorError('transient', 'Kraken is busy or refused the request’s timing; the sync will try again.', opts)
  return new ConnectorError('permanent', 'Kraken refused the request', opts)
}

export interface KrakenKey {
  apiKey: string
  apiSecret: string
}

/** A private answer: Kraken's result, or its error list (kept as data for the probes). */
type Answer = { ok: true; result: unknown } | { ok: false; errors: string[] }

export class KrakenClient {
  private readonly http: HttpClient
  private readonly pub: HttpClient
  private readonly now: () => number
  private readonly key: KrakenKey

  constructor(key: KrakenKey, deps: Omit<ConnectorDeps, 'raw'>, baseUrl = API_BASE) {
    this.key = key
    this.now = () => (deps.clock ?? { now: () => Date.now() }).now()
    const common = { provider: PROVIDER, baseUrl, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.clock ? { clock: deps.clock } : {}), ...(deps.random ? { random: deps.random } : {}) }
    // The REST counter: Starter keys hold 15 and lose 0.33 a second; Ledgers costs 2, other calls 1
    // (docs.kraken.com/api/docs/guides/spot-rest-ratelimits). Stay under the Starter tier.
    this.http = new HttpClient({ ...common, rateLimit: { perSecond: 0.15, burst: 6 }, timeoutMs: 30_000 })
    this.pub = new HttpClient({ ...common, rateLimit: { perSecond: 1, burst: 3 }, timeoutMs: 15_000 })
  }

  private async post(method: string, params: Record<string, string>): Promise<Answer> {
    const nonce = nextNonce(this.now())
    const body = new URLSearchParams({ nonce, ...params }).toString()
    const path = `/0/private/${method}`
    const res = await this.http.request<unknown>({
      method: 'POST',
      path,
      body,
      idempotent: false,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'API-Key': this.key.apiKey, 'API-Sign': krakenSignature(path, nonce, body, this.key.apiSecret) },
    })
    return answer(res.data)
  }

  /** A private read. Only READS; anything else throws before sending. */
  async read<T>(method: string, params: Record<string, string> = {}): Promise<T> {
    if (!READS.has(method)) throw new ConnectorError('permanent', `The Kraken connection only reads (refused ${method.slice(0, 40)}).`, { provider: PROVIDER })
    const a = await this.post(method, params)
    if (!a.ok) throw classifyKrakenError(a.errors)
    return a.result as T
  }

  /**
   * The rights this key has that can move or commit money: each probe Kraken didn't refuse with "Permission denied".
   * Rate limits and outages throw (an unknown answer is never read as "refused").
   */
  async probe(): Promise<ProbeRight[]> {
    const rights: ProbeRight[] = []
    for (const p of PROBES) {
      const a = await this.post(p.method, { ...p.params })
      if (!a.ok) {
        if (a.errors.length === 1 && a.errors[0] === PERMISSION_DENIED) continue
        const e = classifyKrakenError(a.errors)
        if (e.kind === 'rate_limited' || e.kind === 'transient') throw e
        if (a.errors[0] === 'EAPI:Invalid key' || a.errors[0] === 'EAPI:Invalid signature') throw e
      }
      // Accepted, or refused for any reason but permission: the key has the right.
      rights.push(p.right)
    }
    return rights
  }

  /** Last trade price in USD for one Kraken pair (e.g. XBTUSD), or undefined. Public; never fails a sync. */
  async usdPrice(pair: string): Promise<string | undefined> {
    try {
      const res = await this.pub.request<unknown>({ path: '/0/public/Ticker', query: { pair } })
      const a = answer(res.data)
      if (!a.ok || !isRecord(a.result)) return undefined
      const first = Object.values(a.result)[0]
      const c = isRecord(first) && Array.isArray(first.c) ? first.c[0] : undefined
      return typeof c === 'string' && /^\d+(\.\d+)?$/.test(c) && Number(c) > 0 ? c : undefined
    } catch {
      return undefined
    }
  }
}

function answer(data: unknown): Answer {
  if (!isRecord(data)) throw new ConnectorError('transient', 'Kraken sent a response Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })
  const errors = Array.isArray(data.error) ? data.error.filter((x): x is string => typeof x === 'string') : []
  if (errors.length) return { ok: false, errors }
  return { ok: true, result: data.result }
}
