// The Amazon access log's connector side (docs/security/amazon-audit.md): every call reported as an operation name
// and a status, never its URL, query, body or tokens; connect and disconnect reported too.
import { describe, expect, it } from 'vitest'
import type { ConnectionRef } from '@agfn/contracts'
import { MemoryRawSink, runSync } from '@agfn/connector-sdk'
import { fakeClock, fixtureFetch } from '@agfn/connector-sdk/testing'
import { accessOf, auditedFetch, createAmazonConnector, type AmazonAccess } from './index.ts'

const app = { appId: 'amzn1.sellerapps.app.sample', clientId: 'amzn1.application-oa2-client.sample', clientSecret: 'client-secret-sample', redirectUri: 'https://app.example.com/api/connectors/amazon/callback' }
const group = { FinancialEventGroupId: 'GX', ProcessingStatus: 'Closed', FundTransferStatus: 'Succeeded', OriginalTotal: { CurrencyCode: 'USD', CurrencyAmount: 0 }, FundTransferDate: '2026-10-01T10:00:00Z', FinancialEventGroupStart: '2026-09-25T00:00:00Z', FinancialEventGroupEnd: '2026-09-30T00:00:00Z' }

function make(status = 200) {
  const f = fixtureFetch([
    {
      method: 'GET',
      match: () => true,
      respond: (u) =>
        status !== 200 ? { status, json: {} } : u.pathname.endsWith('/financialEvents') ? { json: { payload: { FinancialEvents: {} } } } : { json: { payload: { FinancialEventGroupList: [group] } } },
    },
    { method: 'POST', match: '/auth/o2/token', respond: { json: { access_token: 'Atza|renewed-sample', token_type: 'bearer', expires_in: 3600, refresh_token: 'Atzr|refresh-sample' } } },
  ])
  const log: AmazonAccess[] = []
  const connector = createAmazonConnector({ app, draft: true, audit: (a) => void log.push(a) }, { raw: new MemoryRawSink(), fetch: f.fetch, clock: fakeClock(), random: () => 0, saveSecret: async () => {} })
  return { connector, log }
}
// Expired, so the first sync renews it.
const conn: ConnectionRef = { id: 'conn_amz', workspaceId: 'ws1', connectorKey: 'amazon', secret: { tokens: { accessToken: 'Atza|access-sample', refreshToken: 'Atzr|refresh-sample', expiresAt: 0 } }, config: { sellerId: 'A1SAMPLESELLER' } }

describe('Amazon access log (connector side)', () => {
  it('names each call by Amazon’s operation, never the URL, ids or query', () => {
    expect(accessOf('https://sellingpartnerapi-na.amazon.com/finances/v0/financialEventGroups?MaxResultsPerPage=100&NextToken=secret')).toEqual({ event: 'call', operation: 'listFinancialEventGroups' })
    expect(accessOf('https://sellingpartnerapi-na.amazon.com/finances/v0/financialEventGroups/GROUP-123/financialEvents')).toEqual({ event: 'call', operation: 'listFinancialEventsByGroupId' })
    expect(accessOf('https://sellingpartnerapi-na.amazon.com/orders/v0/orders')).toEqual({ event: 'call', operation: 'other' })
    expect(accessOf('https://api.amazon.com/auth/o2/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'Atzr|x' }) })).toEqual({ event: 'token', operation: 'token.refresh' })
    expect(accessOf('https://api.amazon.com/auth/o2/token', { method: 'POST', body: 'grant_type=authorization_code&code=x' })).toEqual({ event: 'token', operation: 'token.exchange' })
  })

  it('connect logs the code exchange, the check read and the connect; disconnect logs itself', async () => {
    const m = make()
    await m.connector.connect({ spapi_oauth_code: 'code-sample', selling_partner_id: 'A1SAMPLESELLER', redirectUri: app.redirectUri })
    expect(m.log).toEqual([
      { event: 'token', operation: 'token.exchange', status: 200 },
      { event: 'call', operation: 'listFinancialEventGroups', status: 200 },
      { event: 'connect', operation: 'connect', status: null },
    ])
    await m.connector.disconnect!(conn)
    expect(m.log.at(-1)).toEqual({ event: 'disconnect', operation: 'disconnect', status: null })
  })

  it('a sync logs the renewal and every call with its status; nothing secret or financial in any entry', async () => {
    const m = make()
    await runSync(m.connector, conn, null)
    expect(m.log[0]).toEqual({ event: 'token', operation: 'token.refresh', status: 200 })
    expect(m.log.map((a) => a.operation)).toContain('listFinancialEventsByGroupId')
    const text = JSON.stringify(m.log)
    for (const s of ['Atz', 'GX', 'A1SAMPLESELLER', 'amazon.com', 'client-secret']) expect(text).not.toContain(s)
  })

  it('a refused call is logged with its status', async () => {
    const m = make(403)
    await expect(runSync(m.connector, conn, null)).rejects.toThrow()
    expect(m.log).toContainEqual({ event: 'call', operation: 'listFinancialEventGroups', status: 403 })
  })

  it('no response: logged with a null status and the error still thrown; a failing log never fails the call', async () => {
    const log: AmazonAccess[] = []
    const down = auditedFetch(() => Promise.reject(new Error('socket hang up')), (a) => void log.push(a))
    await expect(down('https://sellingpartnerapi-na.amazon.com/finances/v0/financialEventGroups')).rejects.toThrow('socket hang up')
    expect(log).toEqual([{ event: 'call', operation: 'listFinancialEventGroups', status: null }])
    const ok = auditedFetch(async () => new Response('{}'), () => Promise.reject(new Error('db down')))
    expect((await ok('https://sellingpartnerapi-na.amazon.com/finances/v0/financialEventGroups')).status).toBe(200)
  })
})
