// Verified partners on the consent screen: by the signed request's return address, never by the name a client gives itself.
import { afterEach, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import type { Kysely } from 'kysely'
import { withBypass } from '@agfn/db'
import { generateMasterKey, loadKeyRing } from '@agfn/security'
import { boot, type Booted } from './boot.ts'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { loadInstalledModules } from './modules.ts'
import { mintReviewerLink, serverDemoBuilder } from './reviewer.ts'
import { redirectOf, verifiedClientFor } from './verified-clients.ts'

const BASE = 'http://localhost:8787'
const PULSE = 'https://pulseteam.agents.hqpulse.ai/v1/oauth-mcp/callback/moe/aggregate'
let booted: Booted | undefined
afterEach(async () => {
  await booted?.shutdown()
  booted = undefined
})

describe('verifiedClientFor', () => {
  it('Pulse: any one-label <org>.agents.hqpulse.ai, https, exact callback path; nothing else', () => {
    expect(verifiedClientFor(PULSE)).toEqual({ key: 'pulse', name: 'Pulse' })
    for (const org of ['pulseteam', 'venza', 'pvc'])
      expect(verifiedClientFor(`https://${org}.agents.hqpulse.ai/v1/oauth-mcp/callback/moe/aggregate`), org).toEqual({ key: 'pulse', name: 'Pulse' })
    expect(verifiedClientFor('https://VENZA.agents.hqpulse.ai/v1/oauth-mcp/callback/sara.k/aggregate')).toEqual({ key: 'pulse', name: 'Pulse' })
    const path = '/v1/oauth-mcp/callback/moe/aggregate'
    for (const bad of [
      null,
      '',
      'not a url',
      `https://agents.hqpulse.ai${path}`,
      `https://sip.agents.hqpulse.ai${path}`,
      `https://voice.agents.hqpulse.ai${path}`,
      `https://provisioner.agents.hqpulse.ai${path}`,
      `https://a.b.agents.hqpulse.ai${path}`,
      `https://evil.pulseteam.agents.hqpulse.ai${path}`,
      `https://agents.hqpulse.ai.evil.com${path}`,
      `https://pulseteam.agents.hqpulse.ai.evil.com${path}`,
      `https://evil.com/agents.hqpulse.ai${path}`,
      `https://evil.com${path}`,
      `https://-bad.agents.hqpulse.ai${path}`,
      `https://venza.agents.hqpulse.ai.${path}`,
      `http://pulseteam.agents.hqpulse.ai${path}`,
      `https://pulseteam.agents.hqpulse.ai:8443${path}`,
      `https://pulseteam.agents.hqpulse.ai:443${path}x`,
      `https://u:p@pulseteam.agents.hqpulse.ai${path}`,
      `https://pulseteam.agents.hqpulse.ai${path}?next=https://evil.com`,
      `https://pulseteam.agents.hqpulse.ai${path}#x`,
      `https://pulseteam.agents.hqpulse.ai${path}?`,
      `https://pulseteam.agents.hqpulse.ai${path}/`,
      `https://pulseteam.agents.hqpulse.ai${path}/more`,
      'https://pulseteam.agents.hqpulse.ai/v1/oauth-mcp/callback/moe/other',
      'https://pulseteam.agents.hqpulse.ai/v1/oauth-mcp/callback/aggregate',
      'https://pulseteam.agents.hqpulse.ai/v1/oauth-mcp/callback/a/b/aggregate',
      'https://pulseteam.agents.hqpulse.ai/v1/oauth-mcp/callback/a%2Fb/aggregate',
      'https://pulseteam.agents.hqpulse.ai/other/callback',
      'https://pulseteam.agents.hqpulse.ai/v1/oauth-mcp/callback/../../steal',
      'https://chatgpt.com/connector_platform_oauth_redirect',
    ])
      expect(verifiedClientFor(bad), String(bad)).toBeNull()
    expect(redirectOf(`a=1&redirect_uri=${encodeURIComponent(PULSE)}`)).toBe(PULSE)
    expect(redirectOf(undefined)).toBeNull()
  })
})

describe('the consent screen and the saved connection', () => {
  async function atConsent(clientName: string, redirect: string) {
    const config = { ...loadConfig({ AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: BASE, WEB_DIST: '/nonexistent', AGFN_REVIEWER_LINKS: '1' }), runWorker: false }
    booted = await boot({ config, keys: loadKeyRing({ AGFN_MASTER_KEY: generateMasterKey() }), mailer: { send: async () => undefined }, ...(await loadInstalledModules({})) })
    const app = createApp(booted.services)
    const link = await mintReviewerLink({ db: booted.handle.db, buildDemo: serverDemoBuilder(booted.services) }, { label: 'test', baseUrl: BASE })
    const client = (await (await app.request('/api/auth/oauth2/register', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ client_name: clientName, redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'openid offline_access finance:read' }) })).json()) as { client_id: string }
    const verifier = randomBytes(32).toString('base64url')
    const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, scope: 'openid offline_access finance:read', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${BASE}/mcp` })
    const login = (await app.request(`/api/auth/oauth2/authorize?${q}`)).headers.get('location') ?? ''
    const signed = await app.request('/api/review-access/code', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ email: link.email, code: link.url.split('/').pop() }) })
    const cookie = signed.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie }, body: JSON.stringify(body) })
    const next = (await (await post('/api/auth/oauth2/continue', { postLogin: true, oauth_query: login.slice(login.indexOf('?') + 1) })).json()) as { url?: string; redirectURI?: string }
    const consentUrl = next.url ?? next.redirectURI ?? ''
    expect(consentUrl).toContain('/#/connect-ai/consent')
    const consentQuery = consentUrl.slice(consentUrl.indexOf('?') + 1)
    const verified = async (oauthQuery: string) => ((await (await post('/api/ai/verified-client', { oauthQuery })).json()) as { verified: unknown }).verified
    const savedName = async () => {
      const r = await post('/api/ai/consent', { clientId: client.client_id, clientName, oauthQuery: consentQuery, shape: { entityIds: 'all', dataTypes: ['balances'], write: false, reviewMode: 'instant', expiresAt: null } })
      expect(r.status).toBe(200)
      const row = await withBypass('test', () => (booted!.handle.db as Kysely<any>).selectFrom('grants').select('client_name').where('client_id', '=', client.client_id).executeTakeFirstOrThrow())
      return row.client_name as string
    }
    return { consentQuery, verified, savedName }
  }

  it('Pulse’s agent, whatever it calls itself, is shown and saved as Pulse', async () => {
    const f = await atConsent('Hermes Agent', PULSE)
    expect(await f.verified(f.consentQuery)).toEqual({ key: 'pulse', name: 'Pulse' })
    expect(await f.savedName()).toBe('Pulse')
  })

  it('another Pulse customer’s host (venza) is verified through the real flow; a reserved Pulse host is not', async () => {
    const f = await atConsent('Hermes Agent', 'https://venza.agents.hqpulse.ai/v1/oauth-mcp/callback/sara/aggregate')
    expect(await f.verified(f.consentQuery)).toEqual({ key: 'pulse', name: 'Pulse' })
    await booted?.shutdown()
    booted = undefined
    const g = await atConsent('Pulse', 'https://voice.agents.hqpulse.ai/v1/oauth-mcp/callback/sara/aggregate')
    expect(await g.verified(g.consentQuery)).toBeNull()
  })

  it('an altered or unsigned query is not verified', async () => {
    const f = await atConsent('Hermes Agent', PULSE)
    const q = new URLSearchParams(f.consentQuery)
    q.set('scope', 'openid offline_access finance:read records:write')
    expect(await f.verified(q.toString())).toBeNull()
    q.delete('sig')
    expect(await f.verified(q.toString())).toBeNull()
    expect(await f.verified(`redirect_uri=${encodeURIComponent(PULSE)}`)).toBeNull()
  })

  it('a client merely named "Pulse" that returns elsewhere stays unverified, under its own name', async () => {
    const f = await atConsent('Pulse', 'https://evil.example/cb')
    expect(await f.verified(f.consentQuery)).toBeNull()
    expect(await f.savedName()).toBe('Pulse')
  })

  it('ChatGPT is unchanged', async () => {
    const f = await atConsent('ChatGPT', 'https://chatgpt.com/connector_platform_oauth_redirect')
    expect(await f.verified(f.consentQuery)).toBeNull()
    expect(await f.savedName()).toBe('ChatGPT')
  })
})
