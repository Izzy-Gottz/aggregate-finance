// Zoho Books-shaped responses for the fixture, shared by this package's tests (and any server scenario).
import { readFileSync } from 'node:fs'
import type { FixtureRoute } from '@agfn/connector-sdk/testing'

type Row = Record<string, unknown>
export type Fixture = Record<string, unknown>
export const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/redacted/books.json', import.meta.url), 'utf8')) as Fixture

const LISTS: Array<[string, string]> = [
  ['/chartofaccounts', 'chartofaccounts'],
  ['/invoices', 'invoices'],
  ['/customerpayments', 'customer_payments'],
  ['/bills', 'bills'],
  ['/vendorpayments', 'vendorpayments'],
  ['/expenses', 'expenses'],
  ['/journals', 'journals'],
  ['/creditnotes', 'creditnotes'],
  ['/creditnotes/refunds', 'creditnote_refunds'],
  ['/vendorcredits', 'vendorcredits'],
  ['/vendorcredits/refunds', 'vendor_credit_refunds'],
]
const DETAIL: Array<[string, string, string]> = [
  ['/customerpayments/', 'payment_detail', 'payment'],
  ['/vendorpayments/', 'vendorpayment_detail', 'vendorpayment'],
  ['/journals/', 'journal_detail', 'journal'],
  ['/creditnotes/', 'creditnote_detail', 'creditnote'],
  ['/vendorcredits/', 'vendor_credit_detail', 'vendor_credit'],
]

/**
 * page/per_page with page_context.has_more_page, as the docs' pagination page describes; every call needs organization_id.
 * The chart of accounts carries current_balance only when asked with showbalance=true.
 */
export function routes(fix: Fixture = FIXTURE, api = 'https://www.zohoapis.com'): FixtureRoute[] {
  const org = (u: URL) => u.searchParams.get('organization_id')
  const onApi = (u: URL) => u.origin === api && u.pathname.startsWith('/books/v3/')
  return [
    { method: 'GET', match: (u) => onApi(u) && u.pathname === '/books/v3/organizations', respond: { json: { code: 0, message: 'success', organizations: fix.organizations } } },
    ...DETAIL.map(([path, key, one]): FixtureRoute => ({
      method: 'GET',
      match: (u) => onApi(u) && u.pathname.startsWith(`/books/v3${path}`) && /^\d+$/.test(u.pathname.slice(`/books/v3${path}`.length)),
      respond: (u) => {
        if (!org(u)) return { status: 400, json: { code: 6024, message: 'organization_id missing' } }
        const id = decodeURIComponent(u.pathname.split('/').pop() ?? '')
        const doc = (fix[key] as Record<string, Row>)[id]
        return doc ? { json: { code: 0, message: 'success', [one]: doc } } : { status: 404, json: { code: 1002, message: 'not found' } }
      },
    })),
    ...LISTS.map(([path, key]): FixtureRoute => ({
      method: 'GET',
      match: (u) => onApi(u) && u.pathname === `/books/v3${path}`,
      respond: (u) => {
        if (!org(u)) return { status: 400, json: { code: 6024, message: 'organization_id missing' } }
        const page = Number(u.searchParams.get('page') ?? 1)
        const size = Number(u.searchParams.get('per_page') ?? 200)
        const balances = u.searchParams.get('showbalance') === 'true'
        const all = ((fix[key] as Row[]) ?? []).map((r) => (key !== 'chartofaccounts' || balances ? r : Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'current_balance'))))
        return { json: { code: 0, message: 'success', [key]: all.slice((page - 1) * size, page * size), page_context: { page, per_page: size, has_more_page: page * size < all.length } } }
      },
    })),
  ]
}
