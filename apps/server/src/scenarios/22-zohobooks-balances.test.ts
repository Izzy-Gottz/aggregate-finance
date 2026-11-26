// Zoho Books, replayed through the real server: the connector reads the fixture (invoices, payments, credit notes,
// vendor credits, their refunds), then Zoho's own receivable and payable balances. In dollars:
//   Receivable 165.25 = invoice 50.25 + EUR 200.00 at 1.10 (220.00) − open credit note 30.00 − unused payments 50.00
//                       and 25.00 (40.00 less 15.00 refunded)
//   Payable    445.00 = bills 400.00 + 75.00 − open vendor credit 30.00
// When Zoho's figure agrees nothing is said; when it doesn't, the company's drawer names the gap with both figures.
import { describe, expect, it } from 'vitest'
import type { ConnectionRef, NormalizedEvent } from '@agfn/contracts'
import { MemoryRawSink, runSync } from '@agfn/connector-sdk'
import { fakeClock, fixtureFetch } from '@agfn/connector-sdk/testing'
import { createZohoBooksConnector } from '@agfn/connector-zohobooks'
import { FIXTURE, routes, type Fixture } from '../../../../packages/connectors/zohobooks/src/test-routes.ts'
import { connectProvider, entities, signIn, startServer } from './harness.ts'

const NOW = Date.parse('2026-10-10T09:15:00Z')

async function connectorEvents(connectionId: string, fix: Fixture): Promise<NormalizedEvent[]> {
  const ff = fixtureFetch(routes(fix))
  const c = createZohoBooksConnector({ deps: { raw: new MemoryRawSink(), fetch: ff.fetch, clock: fakeClock(NOW), random: () => 0.5 }, oauth: { clientId: 'c', clientSecret: 's', redirectUri: 'https://x/cb' } })
  const conn: ConnectionRef = { id: connectionId, workspaceId: 'ws', connectorKey: 'zohobooks', secret: { dc: 'us', tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: NOW + 3_600_000 } }, config: { organizationId: '700001', dc: 'us', baseCurrency: 'USD' } }
  return (await runSync(c, conn, null)).events
}

async function drawer(fix: Fixture) {
  const srv = await startServer({ scripted: ['zohobooks'] })
  try {
    const s = await signIn(srv, 'founder22@example.test', 'Acme')
    const E = await entities(s)
    const books = await connectProvider(srv, s, 'zohobooks', { entityId: E.Acme, name: 'Zoho Books' })
    const events = await connectorEvents(books.id, fix)
    books.push(() => events)
    expect(await books.sync()).toMatchObject({ status: 'ok' })
    return (await s.get<{ odd: Array<{ label: string; detail: string }> }>(`/api/entities/${E.Acme}`)).body.odd
  } finally {
    await srv.close()
  }
}

describe('scenario 22: Zoho Books balances', { timeout: 120_000 }, () => {
  it('Zoho’s receivable and payable agree with what was read: nothing is flagged', async () => {
    const odd = await drawer(structuredClone(FIXTURE))
    expect(odd.filter((o) => /Zoho Books/.test(o.detail))).toEqual([])
  })

  it('a receivable that disagrees is named, with both figures and when Zoho’s was read', async () => {
    const fix = structuredClone(FIXTURE) as Fixture
    ;(fix.chartofaccounts as Array<Record<string, unknown>>).find((a) => a.account_id === '900006')!.current_balance = 1165.25
    const odd = await drawer(fix)
    const flagged = odd.filter((o) => /accounts receivable/.test(o.detail))
    // The drawer lists a failing check twice (as "Needs review" and as an attention line), with the same text.
    expect(flagged.length).toBeGreaterThan(0)
    expect(flagged.map((o) => o.label)).toContain('Needs review')
    expect([...new Set(flagged.map((o) => o.detail))]).toEqual([
      'Acme: accounts receivable is $1,165.25 in Zoho Books as of 2026-10-10 09:15 UTC, but the open invoices, less open credit notes and unused customer payments, read from Zoho Books in the same sync (from 2026-10-10 09:15 UTC) come to $165.25, $1,000.00 less. Aggregate is double-checking these numbers; a gap like this doesn’t by itself mean either one is wrong.',
    ])
    expect(odd.filter((o) => /accounts payable/.test(o.detail))).toEqual([])
  })
})
