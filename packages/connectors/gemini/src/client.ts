// Gemini exchange REST client (api.gemini.com), for an API key with the Auditor role only (account- or master-level).
//
// Private calls are POSTs with an EMPTY body: the JSON payload ({ request, nonce, ... }) is base64-encoded into
// X-GEMINI-PAYLOAD and signed as hex(HMAC_SHA384(base64(payload), secret)) in X-GEMINI-SIGNATURE, with Content-Type
// text/plain and Cache-Control no-cache (developer.gemini.com/authentication/api-key, read 2026-11-13).
// The nonce is Unix seconds: the key must use Gemini's time-based nonce (±30 s of server time), so no counter has to be
// kept across syncs or machines.
//
// READ-ONLY BY CONSTRUCTION. Two locks: the key's role is checked at connect and before every sync (roles.ts), and this
// client sends only the endpoints in READ_ENDPOINTS, so a call to anything else throws before a byte leaves.
// Signed requests aren't retried here (a retry would resend the same nonce); the scheduler retries the sync.
//
// Sign-in (OAuth): the same POSTs, with "Authorization: Bearer <access_token>" and the base64 JSON payload in
// X-GEMINI-PAYLOAD, which "on OAuth do not require a nonce" (developer.gemini.com/authentication/oauth). OAuth apps are
// "limited to the scopes in the following chart", which lists neither /v1/roles nor /v1/account/list, so a token can't
// call them here: the granted scopes are the read-only proof instead (connector.ts).

import { createHmac } from 'node:crypto'
import { ConnectorError, HttpClient, isRecord, str, type ConnectorDeps, type HttpErrorInfo } from '@agfn/connector-sdk'

export const PROVIDER = 'gemini'
export const API_BASE = 'https://api.gemini.com'

/** Every call this connector may make. Private ones are POST (Gemini's shape) but only read. */
export const READ_ENDPOINTS: Readonly<Record<string, 'private' | 'public'>> = {
  '/v1/roles': 'private',
  // Master keys only: the group's subaccounts (account:read; developer.gemini.com, List Accounts in Group).
  '/v1/account/list': 'private',
  '/v1/notionalbalances/usd': 'private',
  '/v1/mytrades': 'private',
  '/v2/transfers': 'private',
  '/v1/symbols': 'public',
}

export interface GeminiKey {
  apiKey: string
  apiSecret: string
}

/** How a client authenticates: a pasted key (signed), or a sign-in access token (bearer). */
export type GeminiAuth = GeminiKey | { accessToken: string }

/** Calls the OAuth scope chart doesn't list: refused before sending with a token. */
export const KEY_ONLY_ENDPOINTS: ReadonlySet<string> = new Set(['/v1/roles', '/v1/account/list'])

/** The REST host that goes with a sign-in host: exchange.sandbox.gemini.com → api.sandbox.gemini.com. */
export function apiBaseFor(oauthBase: string): string {
  const u = new URL(oauthBase)
  u.hostname = u.hostname.replace(/^exchange\./, 'api.')
  return u.origin
}

/** The payload header and its signature, exactly as Gemini's docs build them. */
export function signGemini(payload: Record<string, unknown>, secret: string): { payload: string; signature: string } {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return { payload: b64, signature: createHmac('sha384', secret).update(b64).digest('hex') }
}

/** A key Gemini refuses during a sync (it used to work). */
export const GEMINI_KEY_REJECTED_SYNC = 'Gemini no longer accepts this API key. Make a new Auditor key and connect again.'
/** The same refusal while connecting: the key never worked here. */
export const GEMINI_KEY_REJECTED_CONNECT = 'Gemini didn’t accept this API key. Check you copied the key and secret from an Auditor key.'

export function classifyGeminiError({ status, headers, body }: Pick<HttpErrorInfo, 'status' | 'headers' | 'body'>, signIn = false): ConnectorError {
  const reason = isRecord(body) ? str(body.reason) : undefined
  const message = ((isRecord(body) ? str(body.message) : undefined) ?? `Gemini HTTP ${status}`).slice(0, 300)
  const opts = { provider: PROVIDER, status, ...(reason ? { code: reason } : {}) }
  if (signIn && (status === 401 || reason === 'InvalidApiKey' || reason === 'InvalidSignature')) {
    return new ConnectorError('auth', 'Gemini no longer accepts Aggregate’s sign-in. Connect Gemini again.', { ...opts, forUser: true })
  }
  if (reason === 'InvalidNonce') {
    return new ConnectorError('auth', 'Gemini refused the request time. Make a new key with "Time-based nonce" (not "Incremental") and connect again.', { ...opts, forUser: true })
  }
  if (reason === 'InvalidApiKey' || reason === 'InvalidSignature' || status === 401) {
    return new ConnectorError('auth', GEMINI_KEY_REJECTED_SYNC, { ...opts, forUser: true })
  }
  if (reason === 'MissingRole' || status === 403) return new ConnectorError('auth', message, opts)
  if (status === 429) {
    const ra = Number(headers?.get('retry-after') ?? '')
    return new ConnectorError('rate_limited', 'Gemini rate limit', { ...opts, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : 10_000 })
  }
  if (status >= 500) return new ConnectorError('transient', message, opts)
  if (status === 400) return new ConnectorError('invalid_input', message, opts)
  return new ConnectorError('permanent', message, opts)
}

/**
 * The last nonce sent per key, in this process. Gemini refuses a nonce that "did not strictly increase"
 * (InvalidNonce, seen on the sandbox when three calls landed in one second), and a sync makes a new client per page, so
 * the memory is per key, not per client.
 */
const lastNonce = new Map<string, number>()
/** Tests only: forget the nonces sent (each test's fake clock starts at the same time). */
export const resetGeminiNonces = (): void => lastNonce.clear()

export class GeminiClient {
  private readonly http: HttpClient
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly auth: GeminiAuth | null

  constructor(
    auth: GeminiAuth | null,
    deps: Omit<ConnectorDeps, 'raw'>,
    baseUrl = API_BASE,
  ) {
    this.auth = auth
    this.now = () => (deps.clock ?? { now: () => Date.now() }).now()
    this.sleep = (ms) => (deps.clock ? deps.clock.sleep(ms) : new Promise((res) => setTimeout(res, ms)))
    this.http = new HttpClient({
      provider: PROVIDER,
      baseUrl,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.random ? { random: deps.random } : {}),
      // Private: 600 a minute, 5 a second recommended; transfers 1 per 5 s (developer.gemini.com/rate-limit). One key's sync stays well under.
      rateLimit: { perSecond: 2, burst: 3 },
      classifyError: (info) => classifyGeminiError(info, auth !== null && 'accessToken' in auth),
    })
  }

  private guard(path: string, kind: 'private' | 'public'): void {
    if (READ_ENDPOINTS[path] !== kind) throw new ConnectorError('permanent', `The Gemini connection only reads; ${path} isn't one of its calls.`, { provider: PROVIDER })
  }

  /** A signed private call: POST, empty body, payload in the header. */
  async call<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
    this.guard(path, 'private')
    if (!this.auth) throw new ConnectorError('invalid_input', 'No Gemini key', { provider: PROVIDER })
    if ('accessToken' in this.auth) {
      if (KEY_ONLY_ENDPOINTS.has(path)) throw new ConnectorError('permanent', `${path} isn't open to Gemini sign-in; it's a key-only call.`, { provider: PROVIDER })
      const payload = Buffer.from(JSON.stringify({ request: path, ...params }), 'utf8').toString('base64')
      const res = await this.http.request<T>({
        method: 'POST',
        path,
        body: '',
        idempotent: false,
        headers: { 'content-type': 'text/plain', 'cache-control': 'no-cache', authorization: `Bearer ${this.auth.accessToken}`, 'x-gemini-payload': payload },
      })
      return res.data
    }
    const key = this.auth
    // Unix seconds (time-based nonce), strictly increasing per key: a second call in the same second waits for the next.
    const prev = lastNonce.get(key.apiKey) ?? 0
    if (Math.floor(this.now() / 1000) <= prev) await this.sleep((prev + 1) * 1000 - this.now())
    const nonce = Math.max(Math.floor(this.now() / 1000), prev + 1)
    lastNonce.set(key.apiKey, nonce)
    const { payload, signature } = signGemini({ request: path, nonce, ...params }, key.apiSecret)
    const res = await this.http.request<T>({
      method: 'POST',
      path,
      body: '',
      idempotent: false,
      headers: { 'content-type': 'text/plain', 'cache-control': 'no-cache', 'x-gemini-apikey': key.apiKey, 'x-gemini-payload': payload, 'x-gemini-signature': signature },
    })
    return res.data
  }

  async get<T>(path: string): Promise<T> {
    this.guard(path, 'public')
    return (await this.http.request<T>({ path })).data
  }
}
