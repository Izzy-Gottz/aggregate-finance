// The Chargebee read-only proof (probe.ts). These answers are what Lead's design expects; the six-key matrix against
// a real test site (probe-matrix.live.test.ts) confirms them before hosted relies on it.
import { describe, expect, it } from 'vitest'
import { MemoryRawSink } from '@agfn/connector-sdk'
import { createChargebeeConnector, CB_KEY_CAN_WRITE, CB_KEY_CANNOT_READ, CB_KEY_GAINED_RIGHTS, CB_KEY_UNPROVEN } from './connector.ts'
import { probeChargebeeKey, probeCustomerId } from './probe.ts'

type Answer = { status: number; code?: string } | 'network'
function site(read: Answer, write: Answer) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  const json = (a: Answer, ok: unknown) => {
    if (a === 'network') throw new TypeError('fetch failed')
    return new Response(JSON.stringify(a.status === 200 ? ok : { api_error_code: a.code, message: 'x' }), { status: a.status, headers: { 'content-type': 'application/json' } })
  }
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url, body: init?.body })
    if ((init?.method ?? 'GET') === 'GET') return json(read, { list: [], next_offset: undefined })
    return json(write, {})
  }
  return { fetch, calls }
}
const R200 = { status: 200 }
const RO = { status: 403, code: 'api_authorization_failed' }
const FULL = { status: 404, code: 'resource_not_found' }

describe('Chargebee read-only probe', () => {
  it('read-only: both reads answer 200 and the update on a made-up customer is refused (403 api_authorization_failed)', async () => {
    const s = site(R200, RO)
    const r = await probeChargebeeKey('acme-test', 'test_key_sample_1234', { fetch: s.fetch, random: () => 0 })
    expect(r.access).toBe('read_only')
    expect(s.calls.map((c) => [c.method, new URL(c.url).pathname])).toEqual([
      ['GET', '/api/v2/subscriptions'],
      ['GET', '/api/v2/invoices'],
      ['POST', '/api/v2/customers/agfn-probe-aaaaaaaaaaaaaaaaaaaaaaaa/update_billing_info'],
    ])
    expect(s.calls[2]!.body).toBe('')
  })

  it('a full-access key (All, Update or Write) gets 404 on the made-up customer: can write', async () => {
    expect((await probeChargebeeKey('acme', 'k_sample_1234567', { fetch: site(R200, FULL).fetch })).access).toBe('can_write')
  })

  it('fails closed: any other answer is unknown, and a key that can’t read is cannot_read (no POST sent)', async () => {
    for (const w of [{ status: 400, code: 'param_wrong_value' }, { status: 404, code: 'site_not_found' }, { status: 403, code: 'other' }, { status: 500 }, 'network' as const]) {
      expect((await probeChargebeeKey('acme', 'k_sample_1234567', { fetch: site(R200, w).fetch })).access).toBe('unknown')
    }
    const pub = site({ status: 401, code: 'api_authentication_failed' }, RO)
    expect((await probeChargebeeKey('acme', 'k_sample_1234567', { fetch: pub.fetch })).access).toBe('cannot_read')
    expect(pub.calls.every((c) => c.method === 'GET')).toBe(true)
  })

  it('the probe id is our marker plus 24 random characters, under Chargebee’s 50', () => {
    const id = probeCustomerId()
    expect(id).toMatch(/^agfn-probe-[a-z0-9]{24}$/)
    expect(id.length).toBeLessThanOrEqual(50)
  })

  it('hosted connect takes only a proven read-only key; every sync re-checks and drops one that gained write rights', async () => {
    const make = (w: Answer) => createChargebeeConnector({ requireReadOnlyProof: true }, { raw: new MemoryRawSink(), fetch: site(R200, w).fetch })
    const input = { site: 'acme-test', apiKey: 'test_key_sample_1234' }
    expect((await make(RO).connect(input)).secret).toEqual(input)
    await expect(make(FULL).connect(input)).rejects.toMatchObject({ message: CB_KEY_CAN_WRITE })
    await expect(make({ status: 400 }).connect(input)).rejects.toMatchObject({ message: CB_KEY_UNPROVEN })
    const noRead = createChargebeeConnector({ requireReadOnlyProof: true }, { raw: new MemoryRawSink(), fetch: site({ status: 403, code: 'api_authorization_failed' }, RO).fetch })
    await expect(noRead.connect(input)).rejects.toMatchObject({ message: CB_KEY_CANNOT_READ })
    const conn = { id: 'c1', workspaceId: 'w', connectorKey: 'chargebee', secret: input, config: { site: 'acme-test' } }
    await expect(make(FULL).sync(conn, null)).rejects.toMatchObject({ kind: 'auth', code: 'key_too_strong', message: CB_KEY_GAINED_RIGHTS })
    await expect(make({ status: 500 }).sync(conn, null)).rejects.toMatchObject({ kind: 'transient' })
    await expect(make(RO).sync(conn, null)).resolves.toMatchObject({ hasMore: false })
    // Later pages of the same run don't probe again: one POST per sync run, not per page.
    const mid = site(R200, FULL)
    const later = createChargebeeConnector({ requireReadOnlyProof: true }, { raw: new MemoryRawSink(), fetch: mid.fetch })
    const midCursor = Buffer.from(JSON.stringify({ v: 1, s: { offset: '["1","2"]', since: null, hwm: null, fallbacks: 0 } })).toString('base64url')
    await later.sync(conn, midCursor)
    expect(mid.calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('logs each probe outcome with statuses and codes only: never the key or site', async () => {
    const lines: unknown[] = []
    const c = createChargebeeConnector({ requireReadOnlyProof: true, keyLog: (l) => void lines.push(l) }, { raw: new MemoryRawSink(), fetch: site(R200, FULL).fetch })
    await c.connect({ site: 'acme-test', apiKey: 'test_key_sample_1234' }).catch(() => undefined)
    expect(lines).toEqual([{ provider: 'chargebee', at: 'connect', access: 'can_write', steps: [{ call: 'subscriptions', status: 200 }, { call: 'invoices', status: 200 }, { call: 'update_probe', status: 404, code: 'resource_not_found' }] }])
    expect(JSON.stringify(lines)).not.toMatch(/acme|test_key/)
  })
})
