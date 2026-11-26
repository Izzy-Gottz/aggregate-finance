// Zoho Books v3 JSON → normalized events. Pure functions; no I/O.
//
// Built from Zoho's API documentation alone (www.zoho.com/books/api/v3/: invoices, customer-payments, bills,
// vendor-payments, expenses, journals, chart-of-accounts, credit-notes, vendor-credits); no real organization has been read. Amounts are JSON numbers
// in the document's currency. Field shapes the docs leave open are listed in the package README.
import type { ConnectionId, CreditNoteUpsert, Currency, Id, InvoiceUpsert, JournalUpsert, Money, PaymentApplied } from '@agfn/contracts'
import { currencyExponent, isRecord, money, normalizeCurrency, str } from '@agfn/connector-sdk'
import { expenseRoleFor, incomeRoleFor } from '@agfn/invoices'

export type ZObject = Record<string, unknown>

export interface MapContext {
  connectionId: ConnectionId
  baseCurrency: Currency
  rawRef?: Id
  /** Account id → ledger role, or 'bank' / 'balance' (see accountRoles). */
  roles?: Readonly<Record<string, string>>
}

function base(ctx: MapContext, externalId: string): { externalId: string; connectionId: ConnectionId; rawRef?: Id } {
  return ctx.rawRef === undefined ? { externalId, connectionId: ctx.connectionId } : { externalId, connectionId: ctx.connectionId, rawRef: ctx.rawRef }
}

/** Zoho ids are numeric strings (the docs' samples also show bare numbers). */
export const idOf = (v: unknown): string | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : str(v)?.trim() || undefined)
export const day = (v: unknown): string | undefined => {
  const s = str(v)
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : undefined
}
/** The month a payment or journal is dated in: part of its id, so a listing can cover one month exactly. */
export const monthOf = (date: string): string => date.slice(0, 7)

export function amt(v: unknown, currency: Currency): Money {
  if (typeof v === 'number' && Number.isFinite(v)) return money(v, currency)
  const s = str(v)?.trim()
  return s && /^-?\d+(\.\d+)?$/.test(s) ? money(s, currency) : { minor: 0, currency }
}
const cents = (minor: number, currency: Currency): Money => ({ minor, currency })
const list = (v: unknown): ZObject[] => (Array.isArray(v) ? v.filter(isRecord) : [])
export const cur = (o: ZObject, ctx: MapContext): Currency => normalizeCurrency(str(o.currency_code), ctx.baseCurrency)

// ---------- invoices ----------

const INVOICE_STATUS: Record<string, InvoiceUpsert['status']> = { draft: 'draft', void: 'void', paid: 'paid', partially_paid: 'partially_paid', sent: 'open', viewed: 'open', overdue: 'open', unpaid: 'open', pending: 'open' }

/** An invoice from the list: `total` is what the customer owes, `balance` what's left of it. */
export function mapInvoice(o: ZObject, ctx: MapContext): InvoiceUpsert | null {
  const id = idOf(o.invoice_id)
  const issueDate = day(o.date)
  if (!id || !issueDate) return null
  const c = cur(o, ctx)
  const total = amt(o.total, c)
  const balance = o.balance === undefined ? total : amt(o.balance, c)
  const paid = cents(Math.max(0, total.minor - balance.minor), c)
  let status = INVOICE_STATUS[str(o.status) ?? ''] ?? 'open'
  if (status === 'open' && paid.minor > 0) status = 'partially_paid'
  const e: InvoiceUpsert = {
    type: 'invoice.upsert',
    ...base(ctx, `inv:${id}`),
    direction: 'receivable',
    counterparty: str(o.customer_name) ?? 'Unknown customer',
    issueDate,
    total,
    amountPaid: status === 'void' || status === 'draft' ? cents(0, c) : paid,
    status,
  }
  const number = str(o.invoice_number)
  if (number) e.number = number
  const due = day(o.due_date)
  if (due) e.dueDate = due
  return e
}

/** A customer payment (its detail, which names the invoices it pays). Money from a credit isn't sent by Zoho here. */
export function mapCustomerPayment(o: ZObject, ctx: MapContext): PaymentApplied | null {
  const id = idOf(o.payment_id)
  const date = day(o.date)
  if (!id || !date) return null
  const c = cur(o, ctx)
  const amount = amt(o.amount, c)
  const applications = list(o.invoices)
    .map((i) => ({ invoiceExternalId: `inv:${idOf(i.invoice_id) ?? ''}`, amount: amt(i.amount_applied, c) }))
    .filter((a) => a.invoiceExternalId !== 'inv:' && a.amount.minor > 0)
  const applied = applications.reduce((s, a) => s + a.amount.minor, 0)
  const e: PaymentApplied = {
    type: 'payment.applied',
    ...base(ctx, `cp:${monthOf(date)}:${id}`),
    direction: 'receivable',
    date,
    amount,
    applications,
    status: 'posted',
  }
  if (amount.minor > applied) e.unapplied = cents(amount.minor - applied, c)
  const customer = str(o.customer_name)
  if (customer) e.counterparty = customer
  const method = str(o.payment_mode)
  if (method) e.method = method
  const ref = str(o.reference_number)
  if (ref) e.reference = ref.slice(0, 140)
  return e
}

// ---------- bills ----------

const BILL_STATUS: Record<string, InvoiceUpsert['status']> = { draft: 'draft', void: 'void', paid: 'paid', partially_paid: 'partially_paid', open: 'open', overdue: 'open', pending_approval: 'draft', approved: 'open' }

export function mapBill(o: ZObject, ctx: MapContext): InvoiceUpsert | null {
  const id = idOf(o.bill_id)
  const issueDate = day(o.date)
  if (!id || !issueDate) return null
  const c = cur(o, ctx)
  const total = amt(o.total, c)
  const balance = o.balance === undefined ? total : amt(o.balance, c)
  const status = BILL_STATUS[str(o.status) ?? ''] ?? 'open'
  const e: InvoiceUpsert = {
    type: 'invoice.upsert',
    ...base(ctx, `bill:${id}`),
    direction: 'payable',
    counterparty: str(o.vendor_name) ?? 'Unknown supplier',
    issueDate,
    total,
    amountPaid: status === 'void' || status === 'draft' ? cents(0, c) : cents(Math.max(0, total.minor - balance.minor), c),
    status,
  }
  const number = str(o.bill_number)
  if (number) e.number = number
  const due = day(o.due_date)
  if (due) e.dueDate = due
  return e
}

/** A vendor payment (its detail, which names the bills it pays). */
export function mapVendorPayment(o: ZObject, ctx: MapContext): PaymentApplied | null {
  const id = idOf(o.payment_id)
  const date = day(o.date)
  if (!id || !date) return null
  const c = cur(o, ctx)
  const amount = amt(o.amount, c)
  const applications = list(o.bills)
    .map((b) => ({ invoiceExternalId: `bill:${idOf(b.bill_id) ?? ''}`, amount: amt(b.amount_applied, c) }))
    .filter((a) => a.invoiceExternalId !== 'bill:' && a.amount.minor > 0)
  const applied = applications.reduce((s, a) => s + a.amount.minor, 0)
  const e: PaymentApplied = {
    type: 'payment.applied',
    ...base(ctx, `vp:${monthOf(date)}:${id}`),
    direction: 'payable',
    date,
    amount,
    applications,
    status: 'posted',
  }
  if (amount.minor > applied) e.unapplied = cents(amount.minor - applied, c)
  const vendor = str(o.vendor_name)
  if (vendor) e.counterparty = vendor
  const method = str(o.payment_mode)
  if (method) e.method = method
  return e
}

// ---------- expenses ----------

function spendRole(accountName: unknown): string {
  const role = expenseRoleFor(str(accountName))
  return role === 'cogs' ? 'other_expense' : role
}

/**
 * An expense → a paid bill and its payment ("expense:<id>"), like FreshBooks and Xero's spend money: the payment clears
 * against the bank row, so a bank feed of the same money links to it instead of counting it twice.
 */
export function mapExpense(o: ZObject, ctx: MapContext): Array<InvoiceUpsert | PaymentApplied> {
  const id = idOf(o.expense_id)
  const date = day(o.date)
  if (!id || !date) return []
  const total = amt(o.total, cur(o, ctx))
  const xid = `expense:${id}`
  const counterparty = str(o.vendor_name) ?? 'Money spent'
  const doc: InvoiceUpsert = {
    type: 'invoice.upsert',
    ...base(ctx, xid),
    direction: 'payable',
    counterparty,
    issueDate: date,
    total,
    amountPaid: total,
    status: 'paid',
    lines: [{ description: str(o.description) ?? str(o.account_name) ?? counterparty, amount: total, category: spendRole(o.account_name) }],
  }
  const pay: PaymentApplied = {
    type: 'payment.applied',
    ...base(ctx, xid),
    direction: 'payable',
    date,
    amount: total,
    counterparty,
    applications: total.minor > 0 ? [{ invoiceExternalId: xid, amount: total }] : [],
    status: 'posted',
    method: 'expense',
  }
  return [doc, pay]
}

// ---------- chart of accounts and journals ----------

/** Account types money sits in, and names that say so. Their journals mirror bank rows, which come from bank feeds. */
const MONEY_TYPES = new Set(['cash', 'bank', 'credit_card', 'payment_clearing'])
const MONEY_ACCOUNT = /cash|bank|card|clearing|undeposited|processor|loan/i

function accountRole(a: ZObject): string {
  const name = str(a.account_name)
  const type = str(a.account_type) ?? ''
  if (type === 'income' || type === 'other_income') return incomeRoleFor(name)
  if (type === 'cost_of_goods_sold') return 'cogs'
  if (type === 'expense' || type === 'other_expense') {
    const role = expenseRoleFor(name)
    return role === 'cogs' ? 'other_expense' : role
  }
  if (MONEY_TYPES.has(type) || MONEY_ACCOUNT.test(name ?? '')) return 'bank'
  return 'balance'
}

/** Account id → ledger role, 'bank' for accounts money sits in, 'balance' for other balance-sheet accounts. */
export function accountRoles(accounts: ZObject[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const a of accounts) {
    const id = idOf(a.account_id)
    if (id) out[id] = accountRole(a)
  }
  return out
}

/**
 * A published journal (its detail, with lines) → journal.upsert, when it has a P&L line. One touching a bank-like
 * account mirrors a bank row, and one on an account the chart didn't show can't be shown not to, so both are skipped.
 * Other balance-sheet lines are carried by one balancing line, as the FreshBooks, QuickBooks and Xero journals are.
 * A draft, or a cash-basis-only journal (journal_type "cash"), isn't posted.
 */
export function mapJournal(o: ZObject, ctx: MapContext): JournalUpsert | null {
  const id = idOf(o.journal_id)
  const date = day(o.journal_date)
  if (!id || !date || str(o.status) === 'draft' || str(o.journal_type) === 'cash') return null
  const c = cur(o, ctx)
  const lines: JournalUpsert['lines'] = []
  let rest = 0
  let sum = 0
  for (const l of list(o.line_items)) {
    const a = amt(l.amount, c)
    const signed = str(l.debit_or_credit) === 'credit' ? -Math.abs(a.minor) : Math.abs(a.minor)
    const account = idOf(l.account_id)
    const role = account ? ctx.roles?.[account] : undefined
    if (!role || role === 'bank') return null
    sum += signed
    if (role === 'balance') rest += signed
    else if (signed) lines.push({ role, amount: cents(signed, c), ...(account ? { accountExternalId: account } : {}) })
  }
  if (!lines.length || sum !== 0) return null
  if (rest) lines.push({ role: rest > 0 ? 'other_assets' : 'other_liabilities', amount: cents(rest, c), memo: 'Balance sheet side in Zoho Books' })
  const e: JournalUpsert = { type: 'journal.upsert', ...base(ctx, `je:${monthOf(date)}:${id}`), date, status: 'posted', lines }
  const memo = str(o.notes) ?? str(o.reference_number)
  if (memo) e.memo = memo.slice(0, 200)
  return e
}

// ---------- credit notes and vendor credits ----------
//
// The ledger books a credit note's whole amount against one thing, so each Zoho credit is sent in up to three parts
// that add up to its total, as the QuickBooks connector splits its credits:
//   "<cn|vc>:YYYY-MM:<id>"  from its detail: the part applied to invoices (bills), with those applications;
//   "<cn|vc>o:<id>"         from the list: its balance, still open (customer credit; a supplier's credit is prepaid);
//   "<cn|vc>r:<refundId>"   from the list of all refunds: money paid back, on the refund's own day.

export type CreditKind = 'cn' | 'vc'
const CREDIT: Record<CreditKind, { direction: 'receivable' | 'payable'; id: string; number: string; party: string; applied: string; doc: string; prefix: string }> = {
  cn: { direction: 'receivable', id: 'creditnote_id', number: 'creditnote_number', party: 'customer_name', applied: 'invoices', doc: 'invoice_id', prefix: 'inv:' },
  vc: { direction: 'payable', id: 'vendor_credit_id', number: 'vendor_credit_number', party: 'vendor_name', applied: 'bills_credited', doc: 'bill_id', prefix: 'bill:' },
}

function creditBase(o: ZObject, kind: CreditKind, ctx: MapContext, externalId: string, date: string, amount: Money): CreditNoteUpsert {
  const k = CREDIT[kind]
  const e: CreditNoteUpsert = { type: 'credit_note.upsert', ...base(ctx, externalId), direction: k.direction, date, amount, appliedTo: 'invoice', status: 'applied', applications: [] }
  const number = str(o[k.number])
  if (number) e.number = number
  const party = str(o[k.party])
  if (party) e.counterparty = party
  return e
}

/** The part of a credit note (vendor credit) applied to invoices (bills), from its detail. Void or draft: nothing. */
export function mapCreditApplied(o: ZObject, kind: CreditKind, ctx: MapContext): CreditNoteUpsert | null {
  const k = CREDIT[kind]
  const id = idOf(o[k.id])
  const date = day(o.date)
  if (!id || !date) return null
  const c = cur(o, ctx)
  const dead = ['void', 'draft'].includes(str(o.status) ?? '')
  const applications = dead
    ? []
    : list(o[k.applied])
        .map((a) => ({ invoiceExternalId: `${k.prefix}${idOf(a[k.doc]) ?? ''}`, amount: amt(a.amount ?? a.credited_amount, c) }))
        .filter((a) => a.invoiceExternalId !== k.prefix && a.amount.minor > 0)
  const total = applications.reduce((s, a) => s + a.amount.minor, 0)
  const e = creditBase(o, kind, ctx, `${kind}:${monthOf(date)}:${id}`, date, cents(total, c))
  e.applications = applications
  if (applications[0]) e.invoiceExternalId = applications[0].invoiceExternalId
  // Nothing applied (or no longer): a zero, void part, so an earlier one is replaced.
  if (!total) e.status = 'void'
  return e
}

/** What's still open on a credit note (vendor credit), from the list: a credit the customer (we) can still use. */
export function mapCreditOpen(o: ZObject, kind: CreditKind, ctx: MapContext): CreditNoteUpsert | null {
  const id = idOf(o[CREDIT[kind].id])
  const date = day(o.date)
  if (!id || !date || str(o.status) !== 'open') return null
  const balance = amt(o.balance, cur(o, ctx))
  if (balance.minor <= 0) return null
  const e = creditBase(o, kind, ctx, `${kind}o:${id}`, date, balance)
  e.appliedTo = 'customer_credit'
  e.status = 'open'
  return e
}

/** A refund of a credit note (vendor credit), from the list of all refunds. Its currency is its credit's. */
export function mapCreditRefund(o: ZObject, kind: CreditKind, currency: Currency, ctx: MapContext): CreditNoteUpsert | null {
  const rid = idOf(o[kind === 'cn' ? 'creditnote_refund_id' : 'vendor_credit_refund_id'])
  const date = day(o.date)
  if (!rid || !date) return null
  const amount = amt(o.amount_fcy ?? o.amount, currency)
  if (amount.minor <= 0) return null
  const e = creditBase(o, kind, ctx, `${kind}r:${rid}`, date, amount)
  // The refunds list names the party customer_name, for vendor credits too.
  const party = str(o.customer_name) ?? str(o.vendor_name)
  if (party) e.counterparty = party
  e.appliedTo = 'refund'
  return e
}

// ---------- open items in the base currency (for the balance check) ----------

/** A Zoho exchange rate (base per unit of the document's currency) as an exact fraction; null if not a positive number. */
export function rateOf(v: unknown): { num: bigint; den: bigint } | null {
  let s = typeof v === 'number' && Number.isFinite(v) ? String(v) : str(v)?.trim()
  if (!s) return null
  if (/e/i.test(s)) s = Number(s).toFixed(12)
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) return null
  const frac = m[2] ?? ''
  const num = BigInt(m[1]! + frac)
  return num > 0n ? { num, den: 10n ** BigInt(frac.length) } : null
}

/** minor × num / den, rounded half away from zero. */
function mulDiv(minor: number, num: bigint, den: bigint): number {
  const n = BigInt(minor) * num
  const q = n / den
  const r = n % den
  const up = (r < 0n ? -r : r) * 2n >= den
  return Number(up ? q + (n < 0n ? -1n : 1n) : q)
}

/** An amount in the base currency at the document's own rate; null when it's foreign and has no rate. */
export function toBase(m: Money, rate: unknown, baseCurrency: Currency): number | null {
  if (m.currency === baseCurrency) return m.minor
  const r = rateOf(rate)
  if (!r) return null
  const shift = currencyExponent(baseCurrency) - currencyExponent(m.currency)
  return shift >= 0 ? mulDiv(m.minor, r.num * 10n ** BigInt(shift), r.den) : mulDiv(m.minor, r.num, r.den * 10n ** BigInt(-shift))
}

/** `part` of a payment in the base currency, by the payment's own base amount (bcy_amount / amount). */
export function shareInBase(part: number, amountMinor: number, baseMinor: number): number {
  if (!amountMinor) return 0
  return mulDiv(part, BigInt(baseMinor), BigInt(amountMinor))
}

/** Statuses whose documents aren't in Zoho's books (not yet approved, drafts, voided). */
const UNPOSTED = new Set(['draft', 'void', 'pending_approval', 'rejected'])
/** An invoice or bill from the list: its balance due, if it's a posted document. */
export const isPostedOpen = (o: ZObject): boolean => !UNPOSTED.has(str(o.status) ?? '')
