import type { ConnectionRef, CreditNoteUpsert, InvoiceUpsert, JournalUpsert, NormalizedEvent, PaymentApplied, ReportSnapshot } from '@agfn/contracts'
import { ConnectorError, MemoryRawSink, runSync } from '@agfn/connector-sdk'
import { assertRedacted, fakeClock, fixtureFetch, runConnectorContract, type FixtureRoute } from '@agfn/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { DAILY_LIMIT, dataCentreOf, getOnly } from './client.ts'
import { createZohoBooksConnector, MAX_READ_MS, SCOPES, windowStart, type ZohoBooksSecret } from './connector.ts'
import { mapBill, mapCreditApplied, mapInvoice, mapVendorPayment, toBase } from './map.ts'
import { FIXTURE, routes, type Fixture } from './test-routes.ts'

const NOW = Date.parse('2026-10-10T12:00:00Z')
const REDIRECT = 'https://app.example.com/api/connectors/zohobooks/callback'
const EU = 'https://www.zohoapis.eu'
const token = (accounts: string, json: unknown): FixtureRoute => ({ method: 'POST', match: (u) => u.origin === accounts && u.pathname === '/oauth/v2/token', respond: { json } })
const tokenJson = { access_token: 'at-new-sample', refresh_token: 'rt-sample', expires_in: 3600, api_domain: EU, token_type: 'Bearer' }

function make(opts: { extra?: FixtureRoute[]; tokens?: Partial<ZohoBooksSecret['tokens']>; dc?: string; saved?: unknown[]; config?: Record<string, unknown>; pageSize?: number; fix?: Fixture; clock?: { now(): number; sleep(ms: number): Promise<void> } } = {}) {
  const dc = opts.dc ?? 'eu'
  const api = dc === 'eu' ? EU : 'https://www.zohoapis.com'
  const ff = fixtureFetch([...(opts.extra ?? []), token('https://accounts.zoho.eu', tokenJson), ...routes(opts.fix ?? FIXTURE, api)])
  const connector = createZohoBooksConnector({
    deps: { raw: new MemoryRawSink(), fetch: ff.fetch, clock: opts.clock ?? fakeClock(NOW), random: () => 0.5, saveSecret: async (_id, s) => void opts.saved?.push(s) },
    oauth: { clientId: 'client-sample', clientSecret: 'secret-sample', redirectUri: REDIRECT },
    ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
  })
  const conn: ConnectionRef = {
    id: 'conn_zb',
    workspaceId: 'ws_1',
    connectorKey: 'zohobooks',
    secret: { dc, tokens: { accessToken: 'at-sample', refreshToken: 'rt-sample', expiresAt: NOW + 3_600_000, ...opts.tokens } } satisfies ZohoBooksSecret,
    config: { organizationId: '700001', dc, baseCurrency: 'USD', ...opts.config },
  }
  return { connector, conn, ff }
}
const find = <T extends NormalizedEvent>(events: NormalizedEvent[], type: T['type'], id: string) => events.filter((e) => e.type === type && e.externalId === id).at(-1) as T | undefined
const listings = (events: NormalizedEvent[]) => events.filter((e) => e.type === 'listing.complete').map((e) => (e as { scope?: string }).scope)
const ctx = { connectionId: 'c', baseCurrency: 'USD' }

describe('Zoho Books connector', () => {
  it('fixture is redacted; asks for READ scopes only', () => {
    assertRedacted(FIXTURE)
    expect(SCOPES.every((s) => /^ZohoBooks\.[a-z]+\.READ$/.test(s))).toBe(true)
  })

  it('passes the connector contract', async () => {
    await runConnectorContract({ make: () => make(), minEvents: 10 })
  })

  it('sign-in link: offline access, consent every time, the READ scopes, at the US accounts host', () => {
    const u = new URL(make().connector.authorizationUrl('state-1'))
    expect(u.origin + u.pathname).toBe('https://accounts.zoho.com/oauth/v2/auth')
    expect(u.searchParams.get('access_type')).toBe('offline')
    expect(u.searchParams.get('prompt')).toBe('consent')
    expect(u.searchParams.get('scope')).toBe(SCOPES.join(','))
  })

  it('connect from the EU: code exchanged at accounts.zoho.eu, one connection per active organization, sharing the token', async () => {
    const { connector, ff } = make()
    const r = await connector.connect({ code: 'code-sample', location: 'eu', 'accounts-server': 'https://accounts.zoho.eu', redirectUri: REDIRECT })
    const post = ff.calls[0]!
    expect(post).toMatchObject({ method: 'POST', url: 'https://accounts.zoho.eu/oauth/v2/token' })
    expect(post.body).toMatchObject({ grant_type: 'authorization_code', code: 'code-sample', redirect_uri: REDIRECT })
    expect(ff.calls[1]!.url).toBe('https://www.zohoapis.eu/books/v3/organizations')
    expect(r.secret).toMatchObject({ dc: 'eu', tokens: { refreshToken: 'rt-sample' } })
    const all = [r, ...((r as { additional?: typeof r[] }).additional ?? [])]
    expect(all.map((x) => x.config!.organizationId)).toEqual(['700001', '700002'])
    expect(all.map((x) => x.config!.baseCurrency)).toEqual(['USD', 'EUR'])
    expect(all.every((x) => x.config!.sharedSecretKey === 'zohobooks:eu:700001')).toBe(true)
  })

  it('refuses a callback from a host that isn’t a Zoho data centre, before any token call', async () => {
    const { connector, ff } = make()
    for (const bad of ['https://accounts.zoho.eu.evil.example', 'http://accounts.zoho.eu', 'https://accounts.zoho.eu/steal']) {
      await expect(connector.connect({ code: 'c', 'accounts-server': bad })).rejects.toThrow(/data centre/)
    }
    expect(ff.calls).toHaveLength(0)
    expect(dataCentreOf(undefined, 'IN')).toBe('in')
    expect(dataCentreOf('https://accounts.zohocloud.ca')).toBe('ca')
    expect(dataCentreOf(undefined, undefined)).toBe('us')
  })

  it('first pass: every document, payments and journals in detail; whole-list listings; drafts and bank journals left out', async () => {
    const { connector, conn, ff } = make()
    const r = await runSync(connector, conn, null)
    const e = r.events
    expect(find<InvoiceUpsert>(e, 'invoice.upsert', 'inv:800001')).toMatchObject({ status: 'paid', total: { minor: 120000 }, amountPaid: { minor: 120000 }, counterparty: 'Sample Customer A' })
    expect(find<InvoiceUpsert>(e, 'invoice.upsert', 'inv:800002')).toMatchObject({ status: 'partially_paid', total: { minor: 30050 }, amountPaid: { minor: 25025 } })
    expect(find<InvoiceUpsert>(e, 'invoice.upsert', 'inv:800003')).toMatchObject({ status: 'void', amountPaid: { minor: 0 } })
    expect(find<PaymentApplied>(e, 'payment.applied', 'cp:2026-09:810002')).toMatchObject({ direction: 'receivable', amount: { minor: 25025 }, applications: [{ invoiceExternalId: 'inv:800002', amount: { minor: 20025 } }], unapplied: { minor: 5000 }, counterparty: 'Sample Customer B' })
    expect(find(e, 'payment.applied', 'cp:2025-01:810003')).toBeDefined()
    expect(find<PaymentApplied>(e, 'payment.applied', 'vp:2026-09:830001')).toMatchObject({ direction: 'payable', applications: [{ invoiceExternalId: 'bill:820002', amount: { minor: 8000 } }] })
    expect(find<InvoiceUpsert>(e, 'invoice.upsert', 'bill:820001')).toMatchObject({ direction: 'payable', status: 'open', amountPaid: { minor: 0 } })
    expect(find<InvoiceUpsert>(e, 'invoice.upsert', 'expense:840001')).toMatchObject({ status: 'paid', counterparty: 'Sample Landlord', lines: [{ category: expect.any(String) }] })
    expect(find<PaymentApplied>(e, 'payment.applied', 'expense:840001')).toMatchObject({ method: 'expense', applications: [{ invoiceExternalId: 'expense:840001' }] })
    const j = find<JournalUpsert>(e, 'journal.upsert', 'je:2026-09:850001')!
    expect(j.lines.map((l) => [l.role, l.amount.minor])).toEqual([[expect.any(String), 5000], ['other_liabilities', -5000]])
    expect(find(e, 'journal.upsert', 'je:2026-09:850002')).toBeUndefined()
    expect(find(e, 'journal.upsert', 'je:2026-09:850003')).toBeUndefined()
    expect(listings(e)).toEqual(['inv:', 'bill:', 'expense:', 'cp:', 'vp:', 'cn:', 'cno:', 'vc:', 'vco:', 'cnr:', 'vcr:', 'je:'])
    // Read-only on the API host; every call names the organization.
    const api = ff.calls.filter((c) => c.url.startsWith(EU))
    expect(api.every((c) => c.method === 'GET' && new URL(c.url).searchParams.get('organization_id') === '700001')).toBe(true)
  })

  it('later passes read payments and journals in detail only for the last three months, and list exactly those months', async () => {
    const { connector, conn, ff } = make()
    const first = await runSync(connector, conn, null)
    const before = ff.calls.length
    const second = await runSync(connector, conn, first.cursor)
    expect(windowStart(NOW)).toBe('2026-08')
    const urls = ff.calls.slice(before).map((c) => new URL(c.url).pathname)
    expect(urls).toContain('/books/v3/customerpayments/810002')
    expect(urls).not.toContain('/books/v3/customerpayments/810003')
    const months = (p: string) => ['2026-08', '2026-09', '2026-10'].map((m) => `${p}${m}:`)
    expect(listings(second.events)).toEqual(['inv:', 'bill:', 'expense:', ...months('cp:'), ...months('vp:'), ...months('cn:'), 'cno:', ...months('vc:'), 'vco:', 'cnr:', 'vcr:', ...months('je:')])
  })

  it('pages through has_more_page', async () => {
    const { connector, conn } = make({ pageSize: 1 })
    const r = await runSync(connector, conn, null)
    expect(['inv:800001', 'inv:800002', 'inv:800003'].every((id) => find(r.events, 'invoice.upsert', id))).toBe(true)
    expect(listings(r.events)).toContain('inv:')
  })

  it('an expired token is renewed at the person’s data centre and saved before any page is read', async () => {
    const saved: unknown[] = []
    const { connector, conn, ff } = make({ tokens: { expiresAt: NOW - 1 }, saved })
    const first = await connector.sync(conn, null)
    expect(ff.calls[0]).toMatchObject({ method: 'POST', url: 'https://accounts.zoho.eu/oauth/v2/token', body: { grant_type: 'refresh_token', refresh_token: 'rt-sample' } })
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ dc: 'eu', tokens: { accessToken: 'at-new-sample', refreshToken: 'rt-sample' } })
    expect(first.updatedSecret).toEqual(saved[0])
    expect(ff.calls[1]!.headers.authorization).toBe('Zoho-oauthtoken at-new-sample')
  })

  it('a refresh token Zoho refuses (HTTP 200, error invalid_code) asks the person to connect again', async () => {
    const { connector, conn } = make({ tokens: { expiresAt: NOW - 1 }, extra: [token('https://accounts.zoho.eu', { error: 'invalid_code' })] })
    const err = await connector.sync(conn, null).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConnectorError)
    expect(err).toMatchObject({ kind: 'auth', code: 'invalid_grant', forUser: true })
  })

  it('401 from the API is an auth error', async () => {
    const { connector, conn } = make({ extra: [{ method: 'GET', match: '/chartofaccounts', respond: { status: 401, json: { code: 57, message: 'You are not authorized to perform this operation' } } }] })
    await expect(connector.sync(conn, null)).rejects.toMatchObject({ kind: 'auth' })
  })

  it('the daily cap pauses with a warning and keeps its place; nothing is sent from that step', async () => {
    const capped: FixtureRoute = { method: 'GET', match: (u) => u.pathname === '/books/v3/invoices', respond: { status: 429, json: { code: 45, message: 'The API call for this organization has exceeded the maximum call rate limit of 1000.' } } }
    const { connector, conn, ff } = make({ extra: [capped] })
    const chart = await connector.sync(conn, null)
    const r = await connector.sync(conn, chart.cursor)
    expect(r).toMatchObject({ events: [], hasMore: false, warnings: [DAILY_LIMIT] })
    expect(r.cursor).toBe(chart.cursor)
    // Thrown at once, not retried in-process.
    expect(ff.calls.filter((c) => new URL(c.url).pathname === '/books/v3/invoices')).toHaveLength(1)
  })

  it('getOnly refuses anything but GET before it leaves', async () => {
    let sent = 0
    const f = getOnly(async () => (sent++, new Response('{}')))
    await expect(f('https://www.zohoapis.com/books/v3/invoices', { method: 'POST' })).rejects.toThrow(/only reads/)
    expect(sent).toBe(0)
  })

  it('disconnect revokes at the data centre; another organization on the same sign-in keeps it', async () => {
    const revoke: FixtureRoute = { method: 'POST', match: (u) => u.origin === 'https://accounts.zoho.eu' && u.pathname === '/oauth/v2/token/revoke', respond: { json: {} } }
    const a = make({ extra: [revoke] })
    expect(await a.connector.disconnect!(a.conn)).toBeUndefined()
    expect(new URL(a.ff.calls[0]!.url).searchParams.get('token')).toBe('rt-sample')
    const b = make({ extra: [revoke], config: { sharedSecretKey: 'zohobooks:eu:700001' } })
    await b.connector.disconnect!(b.conn)
    expect(b.ff.calls).toHaveLength(0)
  })

  it('mappers: a draft bill owes nothing paid; a vendor payment with money left over', () => {
    expect(mapBill({ bill_id: '1', date: '2026-01-02', total: 10, balance: 0, status: 'draft' }, ctx)).toMatchObject({ status: 'draft', amountPaid: { minor: 0 } })
    expect(mapInvoice({ invoice_id: '2', date: '2026-01-02', total: 10, balance: 4, status: 'sent' }, ctx)).toMatchObject({ status: 'partially_paid', amountPaid: { minor: 600 } })
    expect(mapVendorPayment({ payment_id: '3', date: '2026-01-05', amount: 30, bills: [{ bill_id: '9', amount_applied: 20 }] }, ctx)).toMatchObject({ externalId: 'vp:2026-01:3', unapplied: { minor: 1000 } })
    expect(mapInvoice({ invoice_id: '4' }, ctx)).toBeNull()
  })

  it('asks for credit notes and vendor credits (debitnotes) too', () => {
    expect(SCOPES).toEqual(expect.arrayContaining(['ZohoBooks.creditnotes.READ', 'ZohoBooks.debitnotes.READ', 'ZohoBooks.accountants.READ']))
  })
})

const snapOf = (events: NormalizedEvent[]) => events.find((e) => e.type === 'report.snapshot') as ReportSnapshot | undefined
const check = (events: NormalizedEvent[], label: string) => snapOf(events)?.balanceChecks?.find((c) => c.label === label)
const clone = (): Fixture => structuredClone(FIXTURE) as Fixture
const rowsOf = (fix: Fixture, key: string) => fix[key] as Array<Record<string, unknown>>

describe('Zoho Books credit notes, vendor credits and refunds', () => {
  it('a credit note is sent in parts that add up to its total: applied to invoices, refunded, still open', async () => {
    const { connector, conn } = make()
    const e = (await runSync(connector, conn, null)).events
    const applied = find<CreditNoteUpsert>(e, 'credit_note.upsert', 'cn:2026-09:860001')!
    const open = find<CreditNoteUpsert>(e, 'credit_note.upsert', 'cno:860001')!
    const refund = find<CreditNoteUpsert>(e, 'credit_note.upsert', 'cnr:861001')!
    expect(applied).toMatchObject({ direction: 'receivable', appliedTo: 'invoice', status: 'applied', amount: { minor: 5000 }, applications: [{ invoiceExternalId: 'inv:800002', amount: { minor: 5000 } }], number: 'CN-00001' })
    expect(open).toMatchObject({ appliedTo: 'customer_credit', status: 'open', amount: { minor: 3000 } })
    expect(refund).toMatchObject({ appliedTo: 'refund', date: '2026-09-27', amount: { minor: 2000, currency: 'USD' }, counterparty: 'Sample Customer B' })
    expect(applied.amount.minor + open.amount.minor + refund.amount.minor).toBe(10000)
    // A void credit note: a zero, void part, and nothing open.
    expect(find<CreditNoteUpsert>(e, 'credit_note.upsert', 'cn:2026-09:860002')).toMatchObject({ status: 'void', amount: { minor: 0 } })
    expect(find(e, 'credit_note.upsert', 'cno:860002')).toBeUndefined()
  })

  it('a vendor credit the same way, against bills', async () => {
    const { connector, conn } = make()
    const e = (await runSync(connector, conn, null)).events
    expect(find<CreditNoteUpsert>(e, 'credit_note.upsert', 'vc:2026-09:870001')).toMatchObject({ direction: 'payable', appliedTo: 'invoice', amount: { minor: 2500 }, applications: [{ invoiceExternalId: 'bill:820003', amount: { minor: 2500 } }] })
    expect(find<CreditNoteUpsert>(e, 'credit_note.upsert', 'vco:870001')).toMatchObject({ direction: 'payable', appliedTo: 'customer_credit', amount: { minor: 3000 } })
    expect(find<CreditNoteUpsert>(e, 'credit_note.upsert', 'vcr:871001')).toMatchObject({ direction: 'payable', appliedTo: 'refund', amount: { minor: 500 } })
  })

  it('a refund of a foreign credit note is in that credit note’s currency', async () => {
    const fix = clone()
    Object.assign(rowsOf(fix, 'creditnotes')[0]!, { currency_code: 'EUR', exchange_rate: 1.1 })
    const { connector, conn } = make({ fix })
    const e = (await runSync(connector, conn, null)).events
    expect(find<CreditNoteUpsert>(e, 'credit_note.upsert', 'cnr:861001')).toMatchObject({ amount: { minor: 2000, currency: 'EUR' } })
  })

  it('mapper: an applied credit with nothing left on invoices is void and zero, so an earlier part is replaced', () => {
    expect(mapCreditApplied({ creditnote_id: '1', date: '2026-01-02', status: 'closed', invoices: [] }, 'cn', ctx)).toMatchObject({ externalId: 'cn:2026-01:1', status: 'void', amount: { minor: 0 } })
  })
})

describe('Zoho Books balance check (its own chart of accounts, showbalance=true)', () => {
  it('match: receivable and payable in Zoho equal what was read, in the base currency, with the time of the read', async () => {
    const { connector, conn } = make()
    const e = (await runSync(connector, conn, null)).events
    const snap = snapOf(e)!
    expect(snap).toMatchObject({ externalId: 'bal:2026-10-10', kind: 'balance_sheet', currency: 'USD', from: '2026-10-10', to: '2026-10-10' })
    const asOf = new Date(NOW).toISOString()
    // 50.25 + EUR 200 at 1.1 (220.00) − open credit note 30 − unused payments 50 and 25 (40 less 15 refunded).
    expect(check(e, 'accounts receivable')).toEqual({ label: 'accounts receivable', provider: { minor: 16525, currency: 'USD' }, read: { minor: 16525, currency: 'USD' }, asOf, readFrom: asOf, readAs: expect.stringContaining('open invoices') })
    // 400 + 75 − open vendor credit 30.
    expect(check(e, 'accounts payable')).toMatchObject({ provider: { minor: 44500 }, read: { minor: 44500 } })
    // Bank and cash ride along as information, never compared.
    expect(snap.rows.filter((r) => r.section?.startsWith('Bank')).map((r) => [r.account, r.amount.minor])).toEqual([['Business Checking', 500000], ['Petty Cash', 12000]])
    expect(snap.balanceChecks!.map((c) => c.label)).toEqual(['accounts receivable', 'accounts payable'])
  })

  it('read in the same sync: the balances come right after the last open documents, before the refunds and journals', async () => {
    const { connector, conn, ff } = make()
    await runSync(connector, conn, null)
    const paths = ff.calls.map((c) => new URL(c.url)).filter((u) => u.origin === EU).map((u) => u.pathname + (u.searchParams.get('showbalance') ? '?showbalance' : ''))
    const at = paths.indexOf('/books/v3/chartofaccounts?showbalance')
    expect(at).toBeGreaterThan(paths.lastIndexOf('/books/v3/vendorcredits'))
    expect(at).toBeLessThan(paths.indexOf('/books/v3/creditnotes/refunds'))
    expect(paths.filter((p) => p.endsWith('?showbalance'))).toHaveLength(1)
  })

  it('mismatch: both figures are kept as they are, with the as-of time', async () => {
    const fix = clone()
    rowsOf(fix, 'chartofaccounts').find((a) => a.account_id === '900006')!.current_balance = 1165.25
    const { connector, conn } = make({ fix })
    const e = (await runSync(connector, conn, null)).events
    expect(check(e, 'accounts receivable')).toMatchObject({ provider: { minor: 116525 }, read: { minor: 16525 }, asOf: new Date(NOW).toISOString() })
  })

  it('FX: a foreign invoice counts at its own rate in the base currency; without a rate the side isn’t compared', async () => {
    const fix = clone()
    rowsOf(fix, 'invoices').find((i) => i.invoice_id === '800004')!.exchange_rate = 1.25
    let e = (await runSync(make({ fix }).connector, make({ fix }).conn, null)).events
    expect(check(e, 'accounts receivable')!.read).toEqual({ minor: 16525 - 22000 + 25000, currency: 'USD' })
    delete rowsOf(fix, 'invoices').find((i) => i.invoice_id === '800004')!.exchange_rate
    e = (await runSync(make({ fix }).connector, make({ fix }).conn, null)).events
    expect(check(e, 'accounts receivable')).toMatchObject({ provider: { minor: 16525 }, notChecked: 'a EUR invoice came without its exchange rate' })
    expect(check(e, 'accounts receivable')!.read).toBeUndefined()
    expect(check(e, 'accounts payable')!.read).toEqual({ minor: 44500, currency: 'USD' })
  })

  it('toBase: exact decimal rates, currencies with other decimals, half away from zero', () => {
    expect(toBase({ minor: 20000, currency: 'EUR' }, 1.1, 'USD')).toBe(22000)
    expect(toBase({ minor: 20000, currency: 'EUR' }, '1.1', 'USD')).toBe(22000)
    expect(toBase({ minor: 1000, currency: 'JPY' }, 0.0067, 'USD')).toBe(670)
    expect(toBase({ minor: 1, currency: 'EUR' }, 0.5, 'USD')).toBe(1)
    expect(toBase({ minor: 1, currency: 'EUR' }, 0.49, 'USD')).toBe(0)
    expect(toBase({ minor: 500, currency: 'USD' }, 3, 'USD')).toBe(500)
    expect(toBase({ minor: 500, currency: 'EUR' }, 0, 'USD')).toBeNull()
    expect(toBase({ minor: 500, currency: 'EUR' }, undefined, 'USD')).toBeNull()
  })

  it('credit notes reduce receivables and vendor credits reduce payables', async () => {
    const fix = clone()
    fix.creditnotes = []
    fix.vendorcredits = []
    const e = (await runSync(make({ fix }).connector, make({ fix }).conn, null)).events
    expect(check(e, 'accounts receivable')!.read!.minor).toBe(16525 + 3000)
    expect(check(e, 'accounts payable')!.read!.minor).toBe(44500 + 3000)
  })

  it('an unused vendor payment reduces payables, in the base currency the list gives', async () => {
    const fix = clone()
    Object.assign(rowsOf(fix, 'vendorpayments')[0]!, { balance: 10, bcy_balance: 9.5 })
    const e = (await runSync(make({ fix }).connector, make({ fix }).conn, null)).events
    expect(check(e, 'accounts payable')!.read!.minor).toBe(44500 - 950)
  })

  it('an unused foreign payment counts by its own base amount, whatever its currency’s decimals', async () => {
    const fix = clone()
    Object.assign(rowsOf(fix, 'customer_payments').find((p) => p.payment_id === '810004')!, { amount: 4000, bcy_amount: 26.8 })
    Object.assign((fix.payment_detail as Record<string, Record<string, unknown>>)['810004']!, { amount: 4000, amount_refunded: 1500, currency_code: 'JPY' })
    const e = (await runSync(make({ fix }).connector, make({ fix }).conn, null)).events
    // 2,500 yen left of 4,000, whose base amount is $26.80: $16.75 off receivables (instead of $25.00).
    expect(check(e, 'accounts receivable')!.read!.minor).toBe(16525 + 2500 - 1675)
  })

  it('a module Zoho refuses leaves its side not compared, and says why', async () => {
    const refuse: FixtureRoute = { method: 'GET', match: (u) => u.pathname === '/books/v3/creditnotes', respond: { status: 403, json: { code: 57, message: 'not authorized' } } }
    const { connector, conn } = make({ extra: [refuse] })
    const r = await runSync(connector, conn, null)
    expect(check(r.events, 'accounts receivable')).toMatchObject({ notChecked: 'Zoho Books refused credit notes for this sign-in' })
    expect(check(r.events, 'accounts payable')!.read!.minor).toBe(44500)
  })

  it('a read that took over an hour (paused at the daily cap) isn’t compared', async () => {
    let t = NOW
    const { connector, conn } = make({ clock: { now: () => t, sleep: async () => {} }, tokens: { expiresAt: NOW + 10 * 3_600_000 } })
    const first = await connector.sync(conn, null)
    t = NOW + MAX_READ_MS + 1
    const rest = await runSync(connector, conn, first.cursor)
    expect(check(rest.events, 'accounts receivable')).toMatchObject({ notChecked: expect.stringContaining('over an hour') })
  })

  it('unused payment money is remembered: a payment outside the window with money left is read again, others aren’t', async () => {
    const fix = clone()
    Object.assign(rowsOf(fix, 'customer_payments').find((p) => p.payment_id === '810004')!, { date: '2025-02-01' })
    ;(fix.payment_detail as Record<string, Record<string, unknown>>)['810004']!.date = '2025-02-01'
    const { connector, conn, ff } = make({ fix })
    const first = await runSync(connector, conn, null)
    const before = ff.calls.length
    const second = await runSync(connector, conn, first.cursor)
    const urls = ff.calls.slice(before).map((c) => new URL(c.url).pathname)
    expect(urls).toContain('/books/v3/customerpayments/810004')
    expect(urls).not.toContain('/books/v3/customerpayments/810003')
    expect(check(first.events, 'accounts receivable')!.read!.minor).toBe(16525)
    expect(check(second.events, 'accounts receivable')!.read!.minor).toBe(16525)
  })
})
