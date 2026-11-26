// Zoho Books connector (read-only): invoices, customer payments, bills, vendor payments, expenses, credit notes,
// vendor credits, their refunds and published journals. Built from Zoho's API documentation alone (www.zoho.com/books/api/v3/); never run on a real organization.
//
// OAuth 2.0 (a Server-based Application in api-console.zoho.com, Multi DC on), READ scopes only, access_type=offline.
// Sign-in starts at accounts.zoho.com; Zoho sends the person back with `location` and `accounts-server`, which name
// their data centre. That host is checked against DATA_CENTRES before the code (and Aggregate's client secret) goes
// to it, and the API host is that centre's (the token's api_domain when it's the same one). Access tokens last an hour;
// refresh tokens last until revoked and aren't rotated. One sign-in reaches every organization the person belongs to:
// one connection each (organization_id on every call), sharing the token.
//
// Zoho's lists leave deleted records out and most have no "modified since" filter, so each pass reads every list whole
// (200 a page) and a scoped listing.complete takes out what's gone. Payments and journals only say which invoices or
// bills they pay, or their lines, in their detail, so those are fetched one by one, but only for the last few months
// (all of them on the first pass); their ids carry the month, so each month in that window is listed exactly.
//
// Each pass also checks itself against Zoho's own figures: right after the open documents are read, the chart of
// accounts is read with showbalance=true, and its accounts receivable (payable) balance is set beside the open invoices
// (bills) just read, less open credit notes (vendor credits) and unused payments, all in the base currency at each
// document's own rate. Core flags a difference over a cent (checks.ts providerBalances). Bank and cash balances ride
// along as information only: the bank feed is the record of money at the bank.
//
// Limits (introduction page): 100 calls a minute per organization, and a daily cap by plan (1,000 on Free up to 10,000).
// We pace at one a second. The daily cap stops the pass with a warning and keeps its place for the next day.
import type { BalanceCheck, Connector, ConnectionRef, ConnectorDescription, ConnectorHealth, Currency, ListingKind, NormalizedEvent, ReportSnapshot } from '@agfn/contracts'
import { type ConnectorDeps, ConnectorError, cursorCodec, healthFromError, HttpClient, isRecord, normalizeCurrency, type OAuthTokens, requireSecret, str, type SyncResultWithSecret, systemClock } from '@agfn/connector-sdk'
import { AUTHORIZE_URL, classifyZohoError, DATA_CENTRES, dataCentreOf, DEFAULT_DC, getOnly, PROVIDER, zohoToken } from './client.ts'
import { accountRoles, amt, type CreditKind, cur, day, idOf, isPostedOpen, mapBill, mapCreditApplied, mapCreditOpen, mapCreditRefund, mapCustomerPayment, mapExpense, mapInvoice, mapJournal, mapVendorPayment, type MapContext, rateOf, shareInBase, toBase, type ZObject } from './map.ts'

/**
 * One READ scope per module read; the chart of accounts (and its balances) and journals sit under "accountants",
 * organizations under "settings", vendor credits under "debitnotes" (each as the API reference's security lists it).
 */
export const SCOPES = [
  'ZohoBooks.settings.READ',
  'ZohoBooks.invoices.READ',
  'ZohoBooks.customerpayments.READ',
  'ZohoBooks.bills.READ',
  'ZohoBooks.vendorpayments.READ',
  'ZohoBooks.expenses.READ',
  'ZohoBooks.accountants.READ',
  'ZohoBooks.creditnotes.READ',
  'ZohoBooks.debitnotes.READ',
]

const NOT_REVOKED = 'In Zoho, open your account’s Connected Apps (accounts.zoho.com → Sessions → Connected Apps) and remove Aggregate.'
const PAGE = 200
const DETAIL_PAGE = 25
/** Months of payments and journals re-read (with their detail) on each pass after the first. */
export const DETAIL_MONTHS = 3

/** The balances are read right after the last open documents, so the two sides are as close in time as a pass allows. */
const PHASES = ['chart', 'invoices', 'bills', 'expenses', 'customerpayments', 'vendorpayments', 'creditnotes', 'vendorcredits', 'balances', 'creditnoterefunds', 'vendorcreditrefunds', 'journals'] as const
type Phase = (typeof PHASES)[number]
type ListPhase = Exclude<Phase, 'chart' | 'balances'>
const LISTS: Record<ListPhase, { path: string; key: string; scope: string; kinds: ListingKind[]; idKey: string; detail?: string; also?: string }> = {
  invoices: { path: '/invoices', key: 'invoices', scope: 'inv:', kinds: ['invoice'], idKey: 'invoice_id' },
  bills: { path: '/bills', key: 'bills', scope: 'bill:', kinds: ['bill'], idKey: 'bill_id' },
  expenses: { path: '/expenses', key: 'expenses', scope: 'expense:', kinds: ['bill', 'payment'], idKey: 'expense_id' },
  customerpayments: { path: '/customerpayments', key: 'customer_payments', scope: 'cp:', kinds: ['payment'], idKey: 'payment_id', detail: 'payment' },
  vendorpayments: { path: '/vendorpayments', key: 'vendorpayments', scope: 'vp:', kinds: ['payment'], idKey: 'payment_id', detail: 'vendorpayment' },
  journals: { path: '/journals', key: 'journals', scope: 'je:', kinds: ['journal'], idKey: 'journal_id', detail: 'journal' },
  // Detail parts by month ("cn:YYYY-MM:"), open parts from the whole list ("cno:").
  creditnotes: { path: '/creditnotes', key: 'creditnotes', scope: 'cn:', kinds: ['credit_note'], idKey: 'creditnote_id', detail: 'creditnote', also: 'cno:' },
  vendorcredits: { path: '/vendorcredits', key: 'vendorcredits', scope: 'vc:', kinds: ['credit_note'], idKey: 'vendor_credit_id', detail: 'vendor_credit', also: 'vco:' },
  creditnoterefunds: { path: '/creditnotes/refunds', key: 'creditnote_refunds', scope: 'cnr:', kinds: ['credit_note'], idKey: 'creditnote_refund_id' },
  vendorcreditrefunds: { path: '/vendorcredits/refunds', key: 'vendor_credit_refunds', scope: 'vcr:', kinds: ['credit_note'], idKey: 'vendor_credit_refund_id' },
}
/** Which side of the balance check a list feeds, and what a refusal of it leaves out. */
const SIDE: Partial<Record<ListPhase, 'ar' | 'ap'>> = { invoices: 'ar', customerpayments: 'ar', creditnotes: 'ar', bills: 'ap', vendorpayments: 'ap', vendorcredits: 'ap' }
const READ_AS = { ar: 'open invoices, less open credit notes and unused customer payments,', ap: 'open bills, less open vendor credits and unused vendor payments,' }
/** Longer than this between the start of the read and the balances (a pass paused at the daily cap) isn't compared. */
export const MAX_READ_MS = 60 * 60_000
const WORDS: Partial<Record<Phase, string>> = { customerpayments: 'customer payments', vendorpayments: 'vendor payments', creditnotes: 'credit notes', vendorcredits: 'vendor credits', creditnoterefunds: 'credit note refunds', vendorcreditrefunds: 'vendor credit refunds', balances: 'account balances' }

export interface ZohoBooksSecret {
  tokens: OAuthTokens
  /** The data centre the sign-in belongs to (DATA_CENTRES key). */
  dc: string
}

export interface ZohoBooksOptions {
  deps: ConnectorDeps
  oauth: { clientId: string; clientSecret: string; redirectUri: string }
  pageSize?: number
}

interface CursorState {
  p: number
  page: number
  /** When this pass began: the listings name it. */
  started: string
  /** First month (YYYY-MM) whose payments and journals are read in detail this pass; null on the first pass (all). */
  from: string | null
  /** Account id → role from this pass's chart of accounts, for its journals. */
  roles?: Record<string, string>
  /** This pass's open documents in the base currency (minor units), and why a side can't be added up. */
  open?: { ar: number; ap: number; arGap?: string; apGap?: string }
  /** Customer payments with money not yet used, from their last detail: id → [unused, unused in the base currency].
   *  Kept across passes; these are read in detail every pass until it's used. */
  unused?: Record<string, [number, number]>
  /** The same, as this pass finds them; becomes `unused` when the payments list is done. */
  unusedNext?: Record<string, [number, number]>
  /** Credit note / vendor credit id → its currency when it isn't the base one, for its refunds. */
  creditCur?: Record<string, Currency>
}

const isState = (v: unknown): v is CursorState => isRecord(v) && typeof v.p === 'number' && typeof v.page === 'number' && typeof v.started === 'string' && (v.from === null || typeof v.from === 'string')
/** Mapping version: bump when the mapping changes, so existing connections re-read everything once. */
export const MAPPING_VERSION = 2
const codec = cursorCodec<CursorState>(PROVIDER, MAPPING_VERSION, isState)
const isSecret = (s: unknown): s is ZohoBooksSecret => isRecord(s) && isRecord(s.tokens) && typeof s.tokens.accessToken === 'string' && typeof s.dc === 'string'

const dcOf = (secret: ZohoBooksSecret) => {
  const d = DATA_CENTRES[secret.dc]
  if (!d) throw new ConnectorError('invalid_input', 'Zoho Books connection has an unknown data centre', { provider: PROVIDER })
  return d
}

/** Zoho's page_context is an object (the docs also show it as a one-item array). */
function hasMore(data: ZObject): boolean {
  const pc = Array.isArray(data.page_context) ? data.page_context[0] : data.page_context
  return isRecord(pc) && pc.has_more_page === true
}

/** Zoho answers { code: 0, message: "success", … }; any other code with a 200 is an error, never an empty page. */
function body(data: unknown): ZObject {
  if (!isRecord(data) || (data.code !== undefined && data.code !== 0)) {
    throw new ConnectorError('transient', 'Zoho Books sent a response Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })
  }
  return data
}
/** The docs name the payments list both `customer_payments` (its sample) and `customerpayments` (elsewhere). */
const rows = (d: ZObject, key: string): ZObject[] => {
  const v = d[key] ?? (key === 'customer_payments' ? d.customerpayments : undefined)
  return Array.isArray(v) ? v.filter(isRecord) : []
}
const isDailyLimit = (e: unknown) => e instanceof ConnectorError && e.code === 'daily_limit'
const forbidden = (e: unknown) => e instanceof ConnectorError && e.status === 403

/** The month DETAIL_MONTHS before `now`'s month: payments and journals from it on are read in detail. */
export function windowStart(now: number): string {
  const d = new Date(now)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (DETAIL_MONTHS - 1), 1)).toISOString().slice(0, 7)
}
function monthsFrom(from: string, now: number): string[] {
  const out: string[] = []
  const end = new Date(now).toISOString().slice(0, 7)
  let [y, m] = from.split('-').map(Number) as [number, number]
  for (let s = from; s <= end; ) {
    out.push(s)
    m++
    if (m > 12) {
      m = 1
      y++
    }
    s = `${y}-${String(m).padStart(2, '0')}`
  }
  return out
}

export function createZohoBooksConnector(opts: ZohoBooksOptions): Connector & { authorizationUrl(state: string): string } {
  const { deps } = opts
  const clock = deps.clock ?? systemClock
  const pageSize = Math.min(PAGE, Math.max(1, opts.pageSize ?? PAGE))
  const rawFetch = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))

  const token = (dc: string, params: Record<string, string>) => zohoToken(rawFetch, DATA_CENTRES[dc]!.accounts, { client_id: opts.oauth.clientId, client_secret: opts.oauth.clientSecret, ...params }, clock.now())

  async function fresh(secret: ZohoBooksSecret): Promise<{ tokens: OAuthTokens; refreshed: boolean }> {
    const t = secret.tokens
    if (t.expiresAt === undefined || t.expiresAt - 60_000 > clock.now()) return { tokens: t, refreshed: false }
    if (!t.refreshToken) throw new ConnectorError('auth', 'Zoho Books gave no way to renew access. Connect Zoho Books again.', { provider: PROVIDER, forUser: true })
    const next = await token(secret.dc, { grant_type: 'refresh_token', refresh_token: t.refreshToken })
    return { tokens: { ...next, refreshToken: next.refreshToken ?? t.refreshToken }, refreshed: true }
  }

  function client(secret: ZohoBooksSecret, tokens: OAuthTokens): HttpClient {
    return new HttpClient({
      provider: PROVIDER,
      baseUrl: `${dcOf(secret).api}/books/v3`,
      fetch: getOnly(rawFetch),
      clock,
      ...(deps.random ? { random: deps.random } : {}),
      // 100 a minute per organization; stay well under.
      rateLimit: { perSecond: 1, burst: 5 },
      headers: { authorization: `Zoho-oauthtoken ${tokens.accessToken}` },
      classifyError: classifyZohoError,
    })
  }

  const description: ConnectorDescription = {
    key: PROVIDER,
    name: 'Zoho Books',
    group: 'accounting',
    provides: ['invoices', 'bills'],
    freshness: 'syncs every few hours',
    auth: 'oauth',
    dataVersion: MAPPING_VERSION,
  }

  return {
    describe: () => description,

    authorizationUrl(state) {
      const u = new URL(AUTHORIZE_URL)
      u.searchParams.set('response_type', 'code')
      u.searchParams.set('client_id', opts.oauth.clientId)
      u.searchParams.set('redirect_uri', opts.oauth.redirectUri)
      u.searchParams.set('scope', SCOPES.join(','))
      u.searchParams.set('access_type', 'offline')
      // A refresh token comes only with consent; ask every time so a reconnect gets one.
      u.searchParams.set('prompt', 'consent')
      u.searchParams.set('state', state)
      return u.toString()
    },

    /** One connection per organization the person can reach; they share the token. */
    async connect(input) {
      const code = str(input.code)
      if (!code) throw new ConnectorError('invalid_input', 'Zoho sign-in did not return a code', { provider: PROVIDER })
      const dc = dataCentreOf(input['accounts-server'], input.location)
      if (!dc) throw new ConnectorError('invalid_input', 'Zoho sent the sign-in back from a data centre Aggregate doesn’t know, so it was stopped.', { provider: PROVIDER, forUser: true })
      const tokens = await token(dc, { grant_type: 'authorization_code', code, redirect_uri: str(input.redirectUri) ?? opts.oauth.redirectUri })
      if (!tokens.refreshToken) throw new ConnectorError('permanent', 'Zoho didn’t give Aggregate a way to keep reading. Connect Zoho Books again.', { provider: PROVIDER, forUser: true })
      const secret: ZohoBooksSecret = { tokens, dc }
      const res = await client(secret, tokens).request<unknown>({ path: '/organizations' })
      const orgs = rows(body(res.data), 'organizations').filter((o) => idOf(o.organization_id) && o.is_org_active !== false)
      if (!orgs.length) throw new ConnectorError('invalid_input', 'This Zoho sign-in has no Zoho Books organization to read', { provider: PROVIDER, forUser: true })
      const shared = orgs.length > 1 ? { sharedSecretKey: `zohobooks:${dc}:${idOf(orgs[0]!.organization_id)}` } : {}
      const results = orgs.map((o) => {
        const name = str(o.name)
        const config = { organizationId: idOf(o.organization_id)!, dc, baseCurrency: normalizeCurrency(str(o.currency_code), 'USD'), ...(name ? { orgName: name, displayName: `Zoho Books · ${name}` } : {}), ...shared }
        return { secret, config }
      })
      const [first, ...rest] = results
      return { ...first!, ...(rest.length ? { additional: rest } : {}) }
    },

    /** Revokes the refresh token at the person's data centre. Another organization on the same sign-in keeps using it. */
    async disconnect(conn) {
      const secret = requireSecret(PROVIDER, conn.secret, isSecret)
      if (conn.config.sharedSecretKey && conn.config.lastOfGrant !== true) return
      const t = secret.tokens.refreshToken ?? secret.tokens.accessToken
      try {
        const res = await rawFetch(`${dcOf(secret).accounts}/oauth/v2/token/revoke?${new URLSearchParams({ token: t })}`, { method: 'POST' })
        if (!res.ok) return { notRevoked: NOT_REVOKED }
      } catch {
        return { notRevoked: NOT_REVOKED }
      }
      return undefined
    },

    async sync(conn, cursor): Promise<SyncResultWithSecret> {
      const org = str(conn.config.organizationId)
      if (!org) throw new ConnectorError('invalid_input', 'connection has no Zoho Books organization', { provider: PROVIDER })
      const secret = requireSecret(PROVIDER, conn.secret, isSecret)
      const { tokens, refreshed } = await fresh(secret)
      // Keep the new access token before any page can fail.
      const kept: ZohoBooksSecret = { ...secret, tokens }
      if (refreshed) await deps.saveSecret?.(conn.id, kept)
      const http = client(secret, tokens)
      const now = clock.now()

      let state = codec.decode(cursor)
      if (!state || state.p >= PHASES.length) {
        state = { p: 0, page: 1, started: new Date(now).toISOString(), from: state ? windowStart(now) : null, open: { ar: 0, ap: 0 }, ...(state?.unused ? { unused: state.unused } : {}) }
      }
      const st: CursorState = state
      const baseCurrency = normalizeCurrency(str(conn.config.baseCurrency), 'USD')
      const ctx: MapContext = { connectionId: conn.id, baseCurrency, ...(state.roles ? { roles: state.roles } : {}) }
      const phase = PHASES[state.p] as Phase
      const events: NormalizedEvent[] = []
      const warnings: string[] = []
      let next: CursorState = { ...state, p: state.p + 1, page: 1, open: { ...(state.open ?? { ar: 0, ap: 0 }) } }
      const open = next.open!
      const get = (path: string, query: Record<string, string | number> = {}) => http.request<unknown>({ path, query: { organization_id: org, ...query } }).then((r) => body(r.data))
      /** Adds a document's open amount to one side, or notes why that side can't be added up. */
      const add = (side: 'ar' | 'ap', minor: number | null, why: string) => {
        if (minor === null) open[`${side}Gap`] ??= why
        else open[side] += minor
      }
      const inWindow = (date: string) => !st.from || date.slice(0, 7) >= st.from

      try {
        if (phase === 'chart') {
          delete next.roles
          try {
            const roles: Record<string, string> = {}
            for (let page = 1; page <= 20; page++) {
              const d = await get('/chartofaccounts', { page, per_page: PAGE })
              Object.assign(roles, accountRoles(rows(d, 'chartofaccounts')))
              if (!hasMore(d)) break
            }
            next.roles = roles
          } catch (e) {
            if (!forbidden(e)) throw e
            warnings.push('Zoho Books refused the chart of accounts for this sign-in, so journals were skipped.')
          }
        } else if (phase === 'balances') {
          const snap = await balances(state.started)
          if (snap) events.push(snap)
        } else {
          const l = LISTS[phase]
          const skip = phase === 'journals' && !state.roles
          if (!skip) {
            // A detail list fetches each row on its own: smaller pages keep one step short.
            const d = await get(l.path, { page: state.page, per_page: l.detail ? Math.min(pageSize, DETAIL_PAGE) : pageSize })
            if (hasMore(d)) next = { ...next, p: state.p, page: state.page + 1 }
            for (const o of rows(d, l.key)) {
              const id = idOf(o[l.idKey])
              const date = day(o.date ?? o.journal_date)
              if (!id || !date) continue
              await row(phase, o, id, date)
            }
            if (next.p !== state.p) {
              // The whole list was read: what's not seen is gone. Detail lists only for the months read in full.
              const scopes = [...(l.detail && state.from ? monthsFrom(state.from, now).map((m) => `${l.scope}${m}:`) : [l.scope]), ...(l.also ? [l.also] : [])]
              for (const scope of scopes) events.push({ type: 'listing.complete', externalId: `listing:${scope}${state.started}`, connectionId: conn.id, kinds: l.kinds, startedAt: state.started, scope })
              if (phase === 'customerpayments') {
                next.unused = next.unusedNext ?? {}
                delete next.unusedNext
              }
            }
          }
        }
      } catch (e) {
        if (forbidden(e) && phase !== 'chart') {
          // A module this sign-in can't read: skip it, say so, and leave its records alone (no listing).
          events.length = 0
          const side = SIDE[phase as ListPhase]
          next = { ...state, p: state.p + 1, page: 1, open: { ...(state.open ?? { ar: 0, ap: 0 }), ...(side ? { [`${side}Gap`]: state.open?.[`${side}Gap`] ?? `Zoho Books refused ${WORDS[phase] ?? phase} for this sign-in` } : {}) } }
          if (phase === 'customerpayments') delete next.unusedNext
          warnings.push(`Zoho Books refused ${WORDS[phase] ?? phase} for this sign-in, so they were skipped.`)
        } else if (!isDailyLimit(e)) throw e
        else {
          // This step is read again from the same place once the cap resets; nothing from it is sent now.
          events.length = 0
          return { events, cursor: codec.encode(state), hasMore: false, warnings: [(e as ConnectorError).message], ...(refreshed ? { updatedSecret: kept } : {}) }
        }
      }

      function push(e: NormalizedEvent | null) {
        if (e) events.push(e)
      }

      /** One row of a list: its events, and its open amount for the balance check. */
      async function row(p: ListPhase, o: ZObject, id: string, date: string): Promise<void> {
        const l = LISTS[p]
        const raw = async (doc: ZObject) => ({ ...ctx, rawRef: await deps.raw.put(conn.id, `${PROVIDER}.${p}`, id, doc) })
        const detail = async () => {
          const doc = (await get(`${l.path}/${encodeURIComponent(id)}`))[l.detail!]
          return isRecord(doc) ? doc : null
        }
        if (p === 'invoices' || p === 'bills') {
          const side = p === 'invoices' ? 'ar' : 'ap'
          if (isPostedOpen(o)) {
            const bal = amt(o.balance, cur(o, ctx))
            add(side, toBase(bal, o.exchange_rate, baseCurrency), `a ${bal.currency} ${p === 'invoices' ? 'invoice' : 'bill'} came without its exchange rate`)
          }
          const c = await raw(o)
          push(p === 'invoices' ? mapInvoice(o, c) : mapBill(o, c))
        } else if (p === 'expenses') {
          events.push(...mapExpense(o, await raw(o)))
        } else if (p === 'customerpayments') {
          // Money not yet used is owed back to the customer: Zoho takes it off receivables.
          const known = st.unused?.[id]
          const doc = inWindow(date) || known ? await detail() : null
          if (doc) push(mapCustomerPayment(doc, await raw(doc)))
          const baseAmount = o.bcy_amount === undefined ? null : amt(o.bcy_amount, baseCurrency).minor
          let unused: [number, number] | null = null
          if (doc) {
            const c = cur(doc, ctx)
            // In the payment's own minor units, so the ratio to bcy_amount holds for currencies with other decimals.
            const amount = amt(o.amount, c).minor
            const applied = (Array.isArray(doc.invoices) ? doc.invoices.filter(isRecord) : []).reduce((s, i) => s + amt(i.amount_applied, c).minor, 0)
            const left = Math.max(0, amt(doc.amount, c).minor - applied - amt(doc.amount_refunded, c).minor)
            const inBase = c === baseCurrency ? left : baseAmount === null ? null : shareInBase(left, amount, baseAmount)
            if (inBase === null) add('ar', null, `a ${c} customer payment came without its amount in ${baseCurrency}`)
            else unused = [left, inBase]
          } else if (known) unused = known
          if (unused && unused[0] > 0) {
            add('ar', -unused[1], '')
            next.unusedNext = { ...(next.unusedNext ?? {}), [id]: unused }
          }
        } else if (p === 'vendorpayments') {
          const doc = inWindow(date) ? await detail() : null
          if (doc) push(mapVendorPayment(doc, await raw(doc)))
          // Money paid ahead and not yet used: Zoho takes it off payables. The list gives it in the base currency.
          if (o.bcy_balance !== undefined) add('ap', -amt(o.bcy_balance, baseCurrency).minor, '')
          else if (amt(o.balance, baseCurrency).minor) {
            // No base amount: only a payment at rate 1 (or none given) is known to be in the base currency.
            const r = rateOf(o.exchange_rate)
            add('ap', o.exchange_rate === undefined || (r && r.num === r.den) ? -amt(o.balance, baseCurrency).minor : null, `a vendor payment came without its amount in ${baseCurrency}`)
          }
        } else if (p === 'creditnotes' || p === 'vendorcredits') {
          const kind: CreditKind = p === 'creditnotes' ? 'cn' : 'vc'
          const c = cur(o, ctx)
          if (c !== baseCurrency) next.creditCur = { ...(next.creditCur ?? {}), [id]: c }
          // Read in detail when it's new to the window or was changed in it (applied to an invoice since, say).
          const changed = day(o.last_modified_time)
          const doc = inWindow(date) || (changed && inWindow(changed)) ? await detail() : null
          const c2 = await raw(doc ?? o)
          if (doc) push(mapCreditApplied(doc, kind, c2))
          const left = mapCreditOpen(o, kind, c2)
          push(left)
          if (left) {
            const inBase = toBase(left.amount, o.exchange_rate ?? doc?.exchange_rate, baseCurrency)
            add(kind === 'cn' ? 'ar' : 'ap', inBase === null ? null : -inBase, `a ${c} ${kind === 'cn' ? 'credit note' : 'vendor credit'} came without its exchange rate`)
          }
        } else if (p === 'creditnoterefunds' || p === 'vendorcreditrefunds') {
          const kind: CreditKind = p === 'creditnoterefunds' ? 'cn' : 'vc'
          const parent = idOf(o[kind === 'cn' ? 'creditnote_id' : 'vendor_credit_id'])
          push(mapCreditRefund(o, kind, (parent && st.creditCur?.[parent]) || baseCurrency, await raw(o)))
        } else {
          const doc = inWindow(date) ? await detail() : null
          if (doc) push(mapJournal(doc, await raw(doc)))
        }
      }

      /** Zoho's own receivable, payable and bank balances (chart of accounts, showbalance=true), beside what was read. */
      async function balances(readFrom: string): Promise<ReportSnapshot | null> {
        const accounts: ZObject[] = []
        try {
          for (let page = 1; page <= 20; page++) {
            const d = await get('/chartofaccounts', { showbalance: 'true', page, per_page: PAGE })
            accounts.push(...rows(d, 'chartofaccounts'))
            if (!hasMore(d)) break
          }
        } catch (e) {
          if (!forbidden(e)) throw e
          warnings.push('Zoho Books refused the account balances for this sign-in, so they weren’t checked.')
          return null
        }
        const at = clock.now()
        const asOf = new Date(at).toISOString()
        const late = at - Date.parse(readFrom) > MAX_READ_MS ? 'the read took over an hour, so Zoho Books may have changed in between' : undefined
        const sum = (type: string) => {
          const list = accounts.filter((a) => str(a.account_type) === type && a.current_balance !== undefined)
          return list.length ? { list, minor: list.reduce((s, a) => s + amt(a.current_balance, baseCurrency).minor, 0) } : null
        }
        const check = (side: 'ar' | 'ap', type: string, label: string): BalanceCheck | null => {
          const theirs = sum(type)
          if (!theirs) return null
          const gap = late ?? open[`${side}Gap`]
          return {
            label,
            provider: { minor: theirs.minor, currency: baseCurrency },
            asOf,
            readFrom,
            readAs: READ_AS[side],
            ...(gap ? { notChecked: gap } : { read: { minor: open[side], currency: baseCurrency } }),
          }
        }
        const checks = [check('ar', 'accounts_receivable', 'accounts receivable'), check('ap', 'accounts_payable', 'accounts payable')].filter((c): c is BalanceCheck => c !== null)
        const SECTIONS: Record<string, string> = { accounts_receivable: 'Accounts receivable', accounts_payable: 'Accounts payable', bank: 'Bank and cash (information only)', cash: 'Bank and cash (information only)', credit_card: 'Bank and cash (information only)' }
        const shown = accounts.filter((a) => SECTIONS[str(a.account_type) ?? ''] && a.current_balance !== undefined)
        if (!checks.length && !shown.length) return null
        const today = asOf.slice(0, 10)
        return {
          type: 'report.snapshot',
          externalId: `bal:${today}`,
          connectionId: conn.id,
          rawRef: await deps.raw.put(conn.id, `${PROVIDER}.balances`, today, { asOf, chartofaccounts: accounts }),
          kind: 'balance_sheet',
          from: today,
          to: today,
          basis: 'accrual',
          currency: baseCurrency,
          rows: shown.map((a) => {
            const id = idOf(a.account_id)
            return { account: str(a.account_name) ?? 'Account', amount: amt(a.current_balance, baseCurrency), section: SECTIONS[str(a.account_type)!]!, ...(id ? { accountExternalId: id } : {}) }
          }),
          ...(checks.length ? { balanceChecks: checks } : {}),
        }
      }

      const done = next.p >= PHASES.length
      const out: SyncResultWithSecret = { events, cursor: codec.encode(done ? { p: PHASES.length, page: 1, started: next.started, from: next.from, ...(next.unused ? { unused: next.unused } : {}) } : next), hasMore: !done, ...(warnings.length ? { warnings } : {}) }
      if (refreshed) out.updatedSecret = kept
      return out
    },

    async health(conn): Promise<ConnectorHealth> {
      try {
        const secret = requireSecret(PROVIDER, conn.secret, isSecret)
        const t = secret.tokens
        if (t.expiresAt !== undefined && t.expiresAt <= clock.now() && t.refreshToken) return { status: 'ok', message: 'The access token renews on the next sync.' }
        await client(secret, t).request<unknown>({ path: '/organizations' })
        return { status: 'ok', lastSuccessAt: new Date(clock.now()).toISOString() }
      } catch (e) {
        return healthFromError(e)
      }
    },
  }
}

export { DEFAULT_DC }
