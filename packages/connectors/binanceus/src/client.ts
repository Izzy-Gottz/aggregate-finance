// Binance.US REST client (api.binance.us). Fails closed: built to docs.binance.us (read 2026-11-13), never run against a
// real key.
//
// SIGNED calls: the query string (timestamp, recvWindow, then the call's parameters) is signed as
// hex(HMAC_SHA256(query, secret)) and sent as &signature=…, with the key in X-MBX-APIKEY. Errors come back as
// { code, msg } (e.g. -2015 "Invalid API-key, IP, or permissions for action.").
//
// READ-ONLY BY CONSTRUCTION. The client sends only the calls in ENDPOINTS. The one POST is /api/v3/order/test, which
// Binance.US documents as "creates and validates a new order but does not send it into the matching engine". It's
// used only by the key check (connector.ts), with a quantity below every pair's minimum, and is never retried.

import { createHmac } from 'node:crypto'
import { ConnectorError, HttpClient, isRecord, str, type ConnectorDeps, type HttpErrorInfo } from '@agfn/connector-sdk'

export const PROVIDER = 'binanceus'
export const API_BASE = 'https://api.binance.us'

/**
 * Every call this connector may make: method, path, and whether it's signed. The deposit and withdrawal history calls
 * aren't here: their documented responses carry no date, so their rows can't be dated (README).
 */
export const ENDPOINTS: Readonly<Record<string, { method: 'GET' | 'POST'; signed: boolean }>> = {
  '/api/v3/account': { method: 'GET', signed: true },
  '/api/v3/myTrades': { method: 'GET', signed: true },
  '/api/v3/order/test': { method: 'POST', signed: true },
  '/api/v3/exchangeInfo': { method: 'GET', signed: false },
  '/api/v3/ticker/price': { method: 'GET', signed: false },
}

export interface BinanceUsKey {
  apiKey: string
  apiSecret: string
}

export type Params = Record<string, string | number>

/** The signed query string, in the order given, exactly as the docs' examples build it. */
export function signedQuery(params: Params, secret: string): string {
  const q = Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')
  return `${q}&signature=${createHmac('sha256', secret).update(q).digest('hex')}`
}

export function classifyBinanceUsError({ status, headers, body }: Pick<HttpErrorInfo, 'status' | 'headers' | 'body'>): ConnectorError {
  const code = isRecord(body) && typeof body.code === 'number' ? String(body.code) : undefined
  const message = ((isRecord(body) ? str(body.msg) : undefined) ?? `Binance.US HTTP ${status}`).slice(0, 300)
  const opts = { provider: PROVIDER, status, ...(code ? { code } : {}) }
  if (status === 429 || status === 418) {
    const ra = Number(headers?.get('retry-after') ?? '')
    return new ConnectorError('rate_limited', 'Binance.US rate limit', { ...opts, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60_000 })
  }
  if (code === '-2014' || code === '-2015' || status === 401) {
    return new ConnectorError('auth', 'Binance.US doesn’t accept this API key for this call.', { ...opts, forUser: true })
  }
  if (code === '-1021') return new ConnectorError('transient', 'Binance.US refused the request time; trying again later.', opts)
  if (status >= 500) return new ConnectorError('transient', message, opts)
  if (status === 400) return new ConnectorError('invalid_input', message, opts)
  return new ConnectorError('permanent', message, opts)
}

export class BinanceUsClient {
  private readonly http: HttpClient
  private readonly now: () => number
  private readonly key: BinanceUsKey | null

  constructor(key: BinanceUsKey | null, deps: Omit<ConnectorDeps, 'raw'>, baseUrl = API_BASE) {
    this.key = key
    this.now = () => (deps.clock ?? { now: () => Date.now() }).now()
    this.http = new HttpClient({
      provider: PROVIDER,
      baseUrl,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.random ? { random: deps.random } : {}),
      // Request weight limit is 1,200 a minute per IP; one key's sync stays far under.
      rateLimit: { perSecond: 2, burst: 4 },
      classifyError: (info) => classifyBinanceUsError(info),
    })
  }

  private guard(method: 'GET' | 'POST', path: string, signed: boolean): void {
    const e = ENDPOINTS[path]
    if (!e || e.method !== method || e.signed !== signed) throw new ConnectorError('permanent', `The Binance.US connection only reads; ${method} ${path} isn't one of its calls.`, { provider: PROVIDER })
  }

  private async send<T>(method: 'GET' | 'POST', path: string, params: Params, signed: boolean): Promise<T> {
    this.guard(method, path, signed)
    let qs: string
    const headers: Record<string, string> = {}
    if (signed) {
      if (!this.key) throw new ConnectorError('invalid_input', 'No Binance.US key', { provider: PROVIDER })
      qs = signedQuery({ timestamp: Math.floor(this.now()), recvWindow: 5000, ...params }, this.key.apiSecret)
      headers['x-mbx-apikey'] = this.key.apiKey
    } else {
      qs = Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')
    }
    const res = await this.http.request<T>({
      method,
      path: qs ? `${path}?${qs}` : path,
      headers,
      // The order test is never retried; reads are.
      idempotent: method === 'GET',
      ...(method === 'POST' ? { body: '' } : {}),
    })
    return res.data
  }

  get<T>(path: string, params: Params = {}): Promise<T> {
    return this.send<T>('GET', path, params, true)
  }

  publicGet<T>(path: string, params: Params = {}): Promise<T> {
    return this.send<T>('GET', path, params, false)
  }

  /** The key check's order test, and nothing else. */
  orderTest(params: Params): Promise<unknown> {
    return this.send('POST', '/api/v3/order/test', params, true)
  }
}
