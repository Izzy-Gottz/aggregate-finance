// Partner referral links (AGFN_MERCURY_REFERRAL_URL): shown on the provider's connect drawer only when set, https only.
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorDescription } from '@agfn/contracts'
import { generateMasterKey, loadKeyRing } from '@agfn/security'
import { MemoryFileStore } from '@agfn/files'
import { boot, type Booted } from './boot.ts'
import { createApp } from './app.ts'
import { loadConfig, referralLinks } from './config.ts'

const BASE = 'https://books.example.com'
const URL_OK = 'https://mercury.com/r/aggregate-finance'
let booted: Booted | undefined
afterEach(() => booted?.shutdown())

const fake = (key: string, name: string) => ({
  describe: () => ({ key, name, group: 'banks', provides: ['balances'], freshness: 'hours', auth: 'oauth' }),
  begin: async () => ({ kind: 'oauth' as const, url: 'https://example.com' }),
  connect: async () => ({ ok: true }),
  sync: async () => ({ cursor: null }),
})

async function list(extra: Record<string, string> = {}) {
  const outbox: string[] = []
  const config = { ...loadConfig({ AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: BASE, WEB_DIST: '/nonexistent', ...extra }), runWorker: false }
  booted = await boot({ config, keys: loadKeyRing({ AGFN_MASTER_KEY: generateMasterKey() }), mailer: { send: async (m) => void outbox.push(m.text) }, connectors: [(() => fake('mercury', 'Mercury')) as never, (() => fake('brex', 'Brex')) as never], fileStore: new MemoryFileStore() })
  const app = createApp(booted.services)
  await app.request('/api/auth/sign-in/magic-link', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ email: 'self@example.com', callbackURL: '/' }) })
  const link = outbox.at(-1)!.match(/https?:\/\/\S+/)![0]
  const cookie = (await app.request(link.replace(BASE, ''), { headers: { origin: BASE } })).headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  return (await (await app.request('/api/connectors', { headers: { origin: BASE, cookie } })).json()) as Array<ConnectorDescription & { referralUrl?: string }>
}

describe('referral links', () => {
  it('only a plain https URL is taken; anything else shows nothing', () => {
    expect(referralLinks({})).toEqual({})
    expect(referralLinks({ AGFN_MERCURY_REFERRAL_URL: '  ' })).toEqual({})
    expect(referralLinks({ AGFN_MERCURY_REFERRAL_URL: 'http://mercury.com/r/x' })).toEqual({})
    expect(referralLinks({ AGFN_MERCURY_REFERRAL_URL: 'javascript:alert(1)' })).toEqual({})
    expect(referralLinks({ AGFN_MERCURY_REFERRAL_URL: 'not a url' })).toEqual({})
    expect(referralLinks({ AGFN_MERCURY_REFERRAL_URL: 'https://u:p@mercury.com/r/x' })).toEqual({})
    expect(referralLinks({ AGFN_MERCURY_REFERRAL_URL: ` ${URL_OK} ` })).toEqual({ mercury: URL_OK })
    expect(loadConfig({ AUTH_SECRET: 'x'.repeat(40), DATABASE_URL: 'sqlite::memory:', BASE_URL: BASE }).referrals).toBeUndefined()
  })

  it('unset: no connector carries a referral link', async () => {
    const l = await list()
    expect(l.find((d) => d.key === 'mercury')).toBeTruthy()
    expect(l.some((d) => 'referralUrl' in d)).toBe(false)
  })

  it('set: Mercury, and only Mercury, carries it', async () => {
    const l = await list({ AGFN_MERCURY_REFERRAL_URL: URL_OK })
    expect(l.find((d) => d.key === 'mercury')?.referralUrl).toBe(URL_OK)
    expect(l.find((d) => d.key === 'brex')?.referralUrl).toBeUndefined()
  })
})
