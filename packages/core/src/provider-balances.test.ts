// A provider's own account balances (Zoho Books' receivable and payable, from its chart) beside the open documents
// read from it in the same sync: flagged by name with both figures past one cent; never adjusted.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BalanceCheck, ReportSnapshot } from '@agfn/contracts'
import { eur, makeKit, usd, type Backend, type Kit } from './test-kit.ts'

const backends: Backend[] = ['memory', 'sqlite']
const AS_OF = '2026-10-09T08:30:00.000Z'

describe.each(backends)('provider balances (%s)', (backend) => {
  let k: Kit
  let acme: string
  let books: string

  beforeEach(async () => {
    k = await makeKit(backend, { now: '2026-10-09T12:00:00.000Z' })
    acme = await k.company('Acme')
    books = await k.connection({ entityId: acme, key: 'zohobooks' })
  })
  afterEach(async () => {
    await k.close()
  })

  const ar = (provider: number, read: number | null, extra: Partial<BalanceCheck> = {}): BalanceCheck => ({
    label: 'accounts receivable',
    provider: usd(provider),
    asOf: AS_OF,
    readFrom: '2026-10-09T08:20:00.000Z',
    readAs: 'open invoices, less open credit notes and unused customer payments,',
    ...(read === null ? { notChecked: 'a EUR invoice came without its exchange rate' } : { read: usd(read) }),
    ...extra,
  })
  const snap = (checks: BalanceCheck[], day = '2026-10-09'): ReportSnapshot => ({
    type: 'report.snapshot',
    externalId: `bal:${day}`,
    connectionId: books,
    kind: 'balance_sheet',
    from: day,
    to: day,
    basis: 'accrual',
    currency: 'USD',
    rows: [{ account: 'Business Checking', amount: usd(500_000), section: 'Bank and cash (information only)' }],
    balanceChecks: checks,
  })
  const results = async () => (await k.engine.checks(k.ws)).filter((c) => c.name === 'provider_report').map((c) => [c.status, c.expectedMinor, c.actualMinor, c.message])

  it('equal: ok, naming the provider and the time of its figure', async () => {
    await k.engine.post(k.ws, snap([ar(16_525, 16_525)]))
    expect(await results()).toEqual([['ok', null, null, 'Acme: accounts receivable matches Zoho Books ($165.25 as of 2026-10-09 08:30 UTC)']])
  })

  it('tolerance: one cent either way passes, two cents fails', async () => {
    await k.engine.post(k.ws, snap([ar(16_526, 16_525), { ...ar(44_499, 44_500), label: 'accounts payable' }]))
    expect((await results()).map((r) => r[0])).toEqual(['ok', 'ok'])
    await k.engine.post(k.ws, snap([ar(16_527, 16_525), { ...ar(44_498, 44_500), label: 'accounts payable', readAs: 'open bills, less open vendor credits and unused vendor payments,' }]))
    expect(await results()).toEqual([
      ['fail', 16_527, 16_525, 'Acme: accounts receivable is $165.27 in Zoho Books as of 2026-10-09 08:30 UTC, but the open invoices, less open credit notes and unused customer payments, read from Zoho Books in the same sync (from 2026-10-09 08:20 UTC) come to $165.25, $0.02 less. Aggregate is double-checking these numbers; a gap like this doesn’t by itself mean either one is wrong.'],
      ['fail', 44_498, 44_500, 'Acme: accounts payable is $444.98 in Zoho Books as of 2026-10-09 08:30 UTC, but the open bills, less open vendor credits and unused vendor payments, read from Zoho Books in the same sync (from 2026-10-09 08:20 UTC) come to $445.00, $0.02 more. Aggregate is double-checking these numbers; a gap like this doesn’t by itself mean either one is wrong.'],
    ])
  })

  it('the latest snapshot counts; a side that couldn’t be added up says nothing; another currency isn’t compared', async () => {
    await k.engine.post(k.ws, snap([ar(99_999, 16_525)], '2026-10-08'))
    expect((await results()).map((r) => r[0])).toEqual(['fail'])
    await k.engine.post(k.ws, snap([ar(16_525, 16_525)]))
    expect((await results()).map((r) => r[0])).toEqual(['ok'])
    await k.engine.post(k.ws, snap([ar(16_525, null)]))
    expect(await results()).toEqual([])
    await k.engine.post(k.ws, snap([{ ...ar(1, 1), provider: eur(10_000), read: eur(20_000) }]))
    expect(await results()).toEqual([])
  })
})
