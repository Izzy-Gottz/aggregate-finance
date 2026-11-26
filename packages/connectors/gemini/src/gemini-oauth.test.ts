// Gemini sign-in (OAuth): the authorize URL asks for exactly the three read scopes, the token exchange and refresh go
// to /auth/token as JSON, a grant carrying anything more (or saying nothing) is refused at connect and dropped at
// sync, bearer calls skip the key-only endpoints, the sandbox host, and the pasted key as the fallback.
import { beforeEach, describe, expect, it } from 'vitest'
import type { ConnectionRef } from '@agfn/contracts'
import { MemoryRawSink, type FetchLike } from '@agfn/connector-sdk'
import { fakeClock } from '@agfn/connector-sdk/testing'
import {
  apiBaseFor,
  createGeminiConnector,
  GEMINI_GRANT_WIDENED,
  GEMINI_KEY_REJECTED_CONNECT,
  GEMINI_KEY_REJECTED_SYNC,
  GEMINI_SCOPE_MISSING,
  GEMINI_SCOPE_TOO_WIDE,
  GEMINI_SCOPE_UNCLEAR,
  GeminiClient,
  resetGeminiNonces,
  scopeVerdict,
} from './index.ts'

beforeEach(() => resetGeminiNonces())

const OAUTH = { clientId: 'gem_client_sample', clientSecret: 'gem_secret_sample', redirectUri: 'https://staging.example.com/api/connectors/gemini/callback' }
const GOOD = 'account:read,balances:read,history:read'
interface Seen { url: URL; method: string; headers: Record<string, string>; body: unknown }

function site(o: { scope?: string | null; refreshScope?: string | null; refreshed?: boolean } = {}) {
  const calls: Seen[] = []
  const tok = (scope: string | null | undefined, n: number) => ({ access_token: `at_${n}`, refresh_token: `rt_${n}`, token_type: 'bearer', expires_in: 86399, ...(scope === null ? {} : { scope: scope ?? GOOD }) })
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : init?.body
    calls.push({ url, method: init?.method ?? 'GET', headers, body })
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
    if (url.pathname === '/auth/token') {
      const b = body as Record<string, string>
      return json(b.grant_type === 'refresh_token' ? tok(o.refreshScope === undefined ? GOOD : o.refreshScope, 2) : tok(o.scope, 1))
    }
    if (url.pathname === '/auth/token/revoke') return new Response('', { status: 200 })
    if (url.pathname === '/v1/notionalbalances/usd') return json([{ currency: 'USD', amount: '10', amountNotional: '10' }])
    if (url.pathname === '/v1/symbols') return json(['btcusd'])
    if (url.pathname === '/v2/transfers' || url.pathname === '/v1/mytrades') return json([])
    if (url.pathname === '/v1/roles') return json({ isAuditor: true, isTrader: false, isFundManager: false })
    return json({ result: 'error', reason: 'NotFound' }, 404)
  }
  return { fetch, calls }
}

function make(o: Parameters<typeof site>[0] = {}, extra: { oauthBase?: string; apiBase?: string; oauth?: boolean } = {}) {
  const s = site(o)
  const clock = fakeClock()
  const saved: unknown[] = []
  const connector = createGeminiConnector(
    { ...(extra.oauth === false ? {} : { oauth: OAUTH }), ...(extra.oauthBase ? { oauthBase: extra.oauthBase } : {}), ...(extra.apiBase ? { apiBase: extra.apiBase } : {}) },
    { raw: new MemoryRawSink(), fetch: s.fetch, clock, random: () => 0, saveSecret: async (_id, sec) => void saved.push(sec) },
  )
  return { connector, calls: s.calls, clock, saved }
}

describe('Gemini sign-in', () => {
  it('asks for exactly account:read, balances:read and history:read, comma-separated, on exchange.gemini.com/auth', async () => {
    const begin = await make().connector.begin({ state: 'st_1' })
    expect(begin.kind).toBe('oauth')
    const u = new URL((begin as { url: string }).url)
    expect(u.origin + u.pathname).toBe('https://exchange.gemini.com/auth')
    expect(Object.fromEntries(u.searchParams)).toEqual({ response_type: 'code', client_id: OAUTH.clientId, redirect_uri: OAUTH.redirectUri, state: 'st_1', scope: GOOD })
  })

  it('exchanges the code at /auth/token as JSON with the secret in the body, and keeps the grant', async () => {
    const m = make()
    const r = await m.connector.connect({ code: 'code_1' })
    expect(r.secret).toMatchObject({ kind: 'oauth', tokens: { accessToken: 'at_1', refreshToken: 'rt_1', scope: GOOD } })
    const tokenCall = m.calls.find((c) => c.url.pathname === '/auth/token')!
    expect(tokenCall.url.origin).toBe('https://exchange.gemini.com')
    expect(tokenCall.body).toEqual({ grant_type: 'authorization_code', code: 'code_1', redirect_uri: OAUTH.redirectUri, client_id: OAUTH.clientId, client_secret: OAUTH.clientSecret })
    // Bearer call, payload without a nonce, on api.gemini.com.
    const read = m.calls.find((c) => c.url.pathname === '/v1/notionalbalances/usd')!
    expect(read.url.origin).toBe('https://api.gemini.com')
    expect(read.headers.authorization).toBe('Bearer at_1')
    expect(read.headers['x-gemini-apikey']).toBeUndefined()
    expect(JSON.parse(Buffer.from(read.headers['x-gemini-payload']!, 'base64').toString('utf8'))).toEqual({ request: '/v1/notionalbalances/usd' })
  })

  it('refuses a grant with any scope beyond the three, one missing a scope, or one that names none', async () => {
    await expect(make({ scope: `${GOOD},orders:create` }).connector.connect({ code: 'c' })).rejects.toMatchObject({ message: GEMINI_SCOPE_TOO_WIDE })
    await expect(make({ scope: `${GOOD} crypto:send` }).connector.connect({ code: 'c' })).rejects.toMatchObject({ message: GEMINI_SCOPE_TOO_WIDE })
    await expect(make({ scope: 'balances:read,history:read' }).connector.connect({ code: 'c' })).rejects.toMatchObject({ message: GEMINI_SCOPE_MISSING })
    await expect(make({ scope: null }).connector.connect({ code: 'c' })).rejects.toMatchObject({ message: GEMINI_SCOPE_UNCLEAR })
    await expect(make({ scope: '' }).connector.connect({ code: 'c' })).rejects.toMatchObject({ message: GEMINI_SCOPE_UNCLEAR })
    expect(scopeVerdict('history:read balances:read account:read')).toBe('ok')
    expect(scopeVerdict('account:read,balances:read,history:read,addresses:read')).toBe('too_wide')
  })

  it('refreshes near expiry, saves the one-time refresh token first, and re-checks the new grant', async () => {
    const m = make()
    const conn: ConnectionRef = { id: 'conn_g', workspaceId: 'ws', connectorKey: 'gemini', config: {}, secret: { kind: 'oauth', tokens: { accessToken: 'at_old', refreshToken: 'rt_old', expiresAt: m.clock.now() + 60_000, scope: GOOD } } }
    const page = await m.connector.sync(conn, null)
    expect(m.saved).toEqual([{ kind: 'oauth', tokens: expect.objectContaining({ accessToken: 'at_2', refreshToken: 'rt_2' }) }])
    expect(page.updatedSecret).toEqual(m.saved[0])
    const refresh = m.calls.find((c) => c.url.pathname === '/auth/token')!
    expect(refresh.body).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt_old', client_id: OAUTH.clientId, client_secret: OAUTH.clientSecret })
    // Saved before the first read.
    expect(m.calls.findIndex((c) => c.url.pathname === '/auth/token')).toBeLessThan(m.calls.findIndex((c) => c.url.pathname === '/v1/notionalbalances/usd'))

    const wide = make({ refreshScope: `${GOOD},orders:create` })
    await expect(wide.connector.sync({ ...conn }, null)).rejects.toMatchObject({ kind: 'auth', code: 'key_too_strong', message: GEMINI_GRANT_WIDENED })
    expect(wide.calls.some((c) => c.url.pathname === '/v1/notionalbalances/usd')).toBe(false)
    const silent = make({ refreshScope: null })
    await expect(silent.connector.sync({ ...conn }, null)).rejects.toMatchObject({ kind: 'auth' })
    // A stored grant that names more than the three is dropped even without a refresh.
    const stored = make()
    const widened: ConnectionRef = { ...conn, secret: { kind: 'oauth', tokens: { accessToken: 'at_x', refreshToken: 'rt_x', expiresAt: stored.clock.now() + 3_600_000, scope: `${GOOD},orders:create` } } }
    await expect(stored.connector.sync(widened, null)).rejects.toMatchObject({ code: 'key_too_strong' })
  })

  it('a token never calls the key-only endpoints (roles, account list)', async () => {
    const c = new GeminiClient({ accessToken: 'at' }, { fetch: site().fetch })
    await expect(c.call('/v1/roles')).rejects.toThrow(/key-only/)
    await expect(c.call('/v1/account/list')).rejects.toThrow(/key-only/)
  })

  it('the sandbox: sign-in on exchange.sandbox.gemini.com, REST on api.sandbox.gemini.com', async () => {
    expect(apiBaseFor('https://exchange.sandbox.gemini.com')).toBe('https://api.sandbox.gemini.com')
    expect(apiBaseFor('https://exchange.gemini.com')).toBe('https://api.gemini.com')
    const m = make({}, { oauthBase: 'https://exchange.sandbox.gemini.com', apiBase: 'https://api.sandbox.gemini.com' })
    expect(new URL(((await m.connector.begin({ state: 's' })) as { url: string }).url).origin).toBe('https://exchange.sandbox.gemini.com')
    await m.connector.connect({ code: 'c' })
    expect(m.calls.map((c) => c.url.origin)).toEqual(['https://exchange.sandbox.gemini.com', 'https://api.sandbox.gemini.com'])
  })

  it('disconnect revokes the refresh token at /auth/token/revoke', async () => {
    const m = make()
    await m.connector.disconnect!({ id: 'c', workspaceId: 'w', connectorKey: 'gemini', config: {}, secret: { kind: 'oauth', tokens: { accessToken: 'at', refreshToken: 'rt_9', scope: GOOD } } })
    expect(m.calls).toHaveLength(1)
    expect(m.calls[0]!.url.href).toBe('https://exchange.gemini.com/auth/token/revoke')
    expect(m.calls[0]!.body).toEqual({ client_id: OAUTH.clientId, client_secret: OAUTH.clientSecret, token: 'rt_9' })
  })

  it('without the OAuth app, a pasted key is the way in; a key Gemini refuses at connect says “didn’t accept”', async () => {
    const m = make({}, { oauth: false })
    expect((await m.connector.begin({ state: 's' })).kind).toBe('api_key')
    expect(() => m.connector.authorizationUrl('s')).toThrow()
    expect((await m.connector.connect({ apiKey: 'account-sampleKEY1', apiSecret: 'sample-secret' })).secret).toEqual({ apiKey: 'account-sampleKEY1', apiSecret: 'sample-secret' })
    // With the app configured, a key still works.
    expect((await make().connector.connect({ apiKey: 'account-sampleKEY2', apiSecret: 'sample-secret' })).secret).toMatchObject({ apiKey: 'account-sampleKEY2' })
    const refused: FetchLike = async () => new Response(JSON.stringify({ result: 'error', reason: 'InvalidSignature', message: 'x' }), { status: 400 })
    const bad = createGeminiConnector({}, { raw: new MemoryRawSink(), fetch: refused, clock: fakeClock() })
    await expect(bad.connect({ apiKey: 'account-sampleKEY3', apiSecret: 'sample-secret' })).rejects.toMatchObject({ kind: 'auth', message: GEMINI_KEY_REJECTED_CONNECT })
    expect(GEMINI_KEY_REJECTED_CONNECT).toBe('Gemini didn’t accept this API key. Check you copied the key and secret from an Auditor key.')
    const conn: ConnectionRef = { id: 'c', workspaceId: 'w', connectorKey: 'gemini', config: {}, secret: { apiKey: 'account-sampleKEY3', apiSecret: 'sample-secret' } }
    await expect(bad.sync(conn, null)).rejects.toMatchObject({ kind: 'auth', message: GEMINI_KEY_REJECTED_SYNC })
  })
})
