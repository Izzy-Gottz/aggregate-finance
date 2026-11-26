// Zoho Books v3 over HTTPS: data centres, the GET-only guard, the token calls and error classification.
// Docs: www.zoho.com/books/api/v3/oauth/ (Multi DC, token, revoke), /introduction/ (API call limits, error codes 44, 45, 1070).

import { ConnectorError, isRecord, parseTokenResponse, str, type FetchLike, type OAuthTokens } from '@agfn/connector-sdk'

export const PROVIDER = 'zohobooks'

/**
 * Each data centre's accounts host and its API host. The callback's `accounts-server` is checked against this list
 * before Aggregate's client secret is sent anywhere. Canada's accounts host is zohocloud.ca; its API host is zohoapis.ca.
 */
export const DATA_CENTRES: Readonly<Record<string, { accounts: string; api: string }>> = {
  us: { accounts: 'https://accounts.zoho.com', api: 'https://www.zohoapis.com' },
  eu: { accounts: 'https://accounts.zoho.eu', api: 'https://www.zohoapis.eu' },
  in: { accounts: 'https://accounts.zoho.in', api: 'https://www.zohoapis.in' },
  au: { accounts: 'https://accounts.zoho.com.au', api: 'https://www.zohoapis.com.au' },
  jp: { accounts: 'https://accounts.zoho.jp', api: 'https://www.zohoapis.jp' },
  ca: { accounts: 'https://accounts.zohocloud.ca', api: 'https://www.zohoapis.ca' },
  cn: { accounts: 'https://accounts.zoho.com.cn', api: 'https://www.zohoapis.com.cn' },
  sa: { accounts: 'https://accounts.zoho.sa', api: 'https://www.zohoapis.sa' },
  ae: { accounts: 'https://accounts.zoho.ae', api: 'https://www.zohoapis.ae' },
}
export const DEFAULT_DC = 'us'
/** Sign-in always starts at the US accounts host; with Multi DC on, Zoho sends people from other centres home. */
export const AUTHORIZE_URL = `${DATA_CENTRES.us!.accounts}/oauth/v2/auth`

/** The data centre named by a callback's accounts-server (or location), or undefined when it isn't one we know. */
export function dataCentreOf(accountsServer: unknown, location?: unknown): string | undefined {
  const s = str(accountsServer)
  if (s) {
    const origin = (() => {
      try {
        const u = new URL(s)
        return u.protocol === 'https:' && !u.username && !u.password && (u.pathname === '/' || u.pathname === '') && !u.search ? u.origin : undefined
      } catch {
        return undefined
      }
    })()
    const hit = Object.entries(DATA_CENTRES).find(([, d]) => d.accounts === origin)
    return hit?.[0]
  }
  const loc = str(location)?.toLowerCase()
  if (!loc) return DEFAULT_DC
  return loc in DATA_CENTRES ? loc : undefined
}

/** Every call through the data client is a GET; anything else throws before a byte leaves. */
export function getOnly(inner: FetchLike): FetchLike {
  return (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method !== 'GET') return Promise.reject(new ConnectorError('permanent', 'The Zoho Books connection only reads.', { provider: PROVIDER }))
    return inner(input, init)
  }
}

export const DAILY_LIMIT = 'Zoho Books’ daily API limit for this organization is used up, so this sync paused. It picks up where it stopped tomorrow; nothing was changed.'
/** A wait longer than this stops the sync instead of sleeping; the scheduler comes back. */
const MAX_WAIT_MS = 2 * 60_000

/** Zoho's body: { code, message }. Code 45: the plan's daily cap; 44: 100 a minute; 1070: too many at once. */
export function classifyZohoError({ status, body }: { status: number; headers: Headers; body: unknown }): ConnectorError | undefined {
  const b = isRecord(body) ? body : {}
  const code = typeof b.code === 'number' ? b.code : Number(b.code)
  const opts = { provider: PROVIDER, status }
  if (status === 429 || code === 44 || code === 45 || code === 1070) {
    if (code === 45) // A long wait: thrown at once rather than retried in-process (HttpClient maxRetryAfterMs).
      return new ConnectorError('rate_limited', DAILY_LIMIT, { ...opts, code: 'daily_limit', forUser: true, retryAfterMs: 6 * 3_600_000 })
    return new ConnectorError('rate_limited', 'Zoho Books rate limit', { ...opts, retryAfterMs: Math.min(60_000, MAX_WAIT_MS) })
  }
  // Zoho's message can quote the request; keep only its code.
  const detail = `Zoho Books HTTP ${status}${Number.isFinite(code) ? ` (code ${code})` : ''}`
  if (status === 401 || status === 403) return new ConnectorError('auth', detail, opts)
  if (status >= 500) return new ConnectorError('transient', detail, opts)
  return new ConnectorError('permanent', detail, opts)
}

/**
 * A token call (code exchange or refresh) at a data centre's accounts host. Zoho answers a refused grant with HTTP 200
 * and `{ "error": "invalid_code" }`, so the body decides, not the status. Form-encoded; never the data client.
 */
export async function zohoToken(fetchFn: FetchLike, accounts: string, params: Record<string, string>, now: number): Promise<OAuthTokens> {
  let res: Response
  try {
    res = await fetchFn(`${accounts}/oauth/v2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() })
  } catch (e) {
    throw new ConnectorError('transient', 'Zoho sign-in could not be reached', { provider: PROVIDER, cause: e })
  }
  const data = (await res.json().catch(() => undefined)) as unknown
  const err = isRecord(data) ? str(data.error) : undefined
  if (err) {
    // A code or refresh token Zoho won't take: the person has to connect again.
    const revoked = err === 'invalid_code' || err === 'invalid_grant'
    throw new ConnectorError('auth', revoked ? 'Zoho no longer accepts Aggregate’s access to this organization. Connect Zoho Books again.' : `Zoho sign-in refused (${err.slice(0, 40)})`, { provider: PROVIDER, code: revoked ? 'invalid_grant' : err.slice(0, 40), forUser: revoked })
  }
  if (res.status >= 500) throw new ConnectorError('transient', `Zoho sign-in HTTP ${res.status}`, { provider: PROVIDER, status: res.status })
  if (!res.ok) throw new ConnectorError('auth', `Zoho sign-in HTTP ${res.status}`, { provider: PROVIDER, status: res.status })
  return parseTokenResponse(data, PROVIDER, now)
}
