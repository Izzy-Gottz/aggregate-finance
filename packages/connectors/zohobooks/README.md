# @agfn/connector-zohobooks

Read-only Zoho Books connector (OAuth 2.0, API v3). Built from Zoho's API documentation alone: it has never run on a
real organization, and `fixtures/redacted/books.json` is hand-built from the shapes in those docs, not recorded.

Docs read (2026-11-13), all under www.zoho.com/books/api/v3/:
- `oauth/`: authorize at `{Accounts_URL}/oauth/v2/auth` (`access_type=offline`, `prompt=consent`), token at
  `/oauth/v2/token`, revoke at `/oauth/v2/token/revoke?token=`. Access tokens last an hour; refresh tokens until revoked.
  Multi DC: the redirect carries `location` and `accounts-server`; every token call goes to that accounts host. Scope
  format `ZohoBooks.<module>.<READ|…>`.
- `introduction/`: API host per data centre (`https://www.zohoapis.<tld>/books/v3`), `organization_id` on every call,
  limits (100 a minute per organization; daily 1,000 Free / 2,000 Standard / 5,000 Professional / 10,000 Premium+;
  HTTP 429 with code 44 per minute, 45 daily, 1070 concurrent).
- `pagination/`: `page`, `per_page` (200 default), `page_context.has_more_page`.
- `invoices/`, `customer-payments/`, `bills/`, `vendor-payments/`, `expenses/`, `journals/`, `chart-of-accounts/`,
  `organizations/`, `credit-notes/`, `vendor-credits/`: list and detail shapes used by `map.ts`. Read from Zoho's
  OpenAPI files (www.zoho.com/books/api/v3/openapi-all.zip), whose `security` lists give each call's scope:
  `list_credit_notes`, `get_credit_note`, `list_credit_note_refunds_of_all_credit_notes` → `ZohoBooks.creditnotes.READ`;
  `list_vendor_credits`, `get_vendor_credit`, `list_vendor_credit_refunds_of_all_vendor_credits` →
  `ZohoBooks.debitnotes.READ`; `list_chart_of_accounts` → `ZohoBooks.accountants.READ`.
- Balances: `chart-of-accounts.yml`, `list_chart_of_accounts` takes `showbalance` ("Boolean to get current balance of
  accounts.") and each account in `list-chart-of-accounts-response` carries `current_balance` ("Current Balance in the
  account").

Terms: Zoho Developer Agreement (zoho.com/developer/terms.html), "Customer Data": no access "without the customer's
knowledge and explicit consent". It asks nothing about deleting data on disconnect, so Zoho Books isn't in
`ERASE_ON_DISCONNECT`; "Disconnect and delete its data" still deletes everything.

How it's counted:
- Posting books, like QuickBooks, Xero and FreshBooks. Invoices keep the gross total and the customer's name; customer
  payments are `payment.applied` receivable, applied to the invoices their detail names. Bills and vendor payments the
  same, payable.
- An expense is a paid bill plus its payment (`expense:<id>`), so a bank row of the same money links to it.
- A journal touching a bank-like account (cash, bank, credit card, payment clearing, or a money-sounding name), or an
  account the chart didn't show, is skipped: money at the bank comes only from bank feeds. Drafts and cash-basis-only
  journals (`journal_type: cash`) aren't posted.

Credit notes and vendor credits: the ledger books a credit's whole amount against one thing, so each is sent in up to
three parts that add up to its total (as the QuickBooks connector splits its credits):
- `cn:YYYY-MM:<id>` (`vc:` for vendor credits), from the detail: the part applied to invoices (`invoices[].amount`) or
  bills (`bills_credited[].amount`), with those applications. Void, draft or nothing applied: a zero, void part.
- `cno:<id>` (`vco:`), from the list: the open `balance` of an `open` credit, a customer credit (prepaid for a supplier's).
- `cnr:<refundId>` (`vcr:`), from the all-refunds lists (`/creditnotes/refunds`, `/vendorcredits/refunds`): money paid
  back, on the refund's day, in its credit's currency (`amount_fcy`).
- Detail is read on the first pass, then for credits dated in the window or changed in it (`last_modified_time`).
- Refunds of a customer payment's unused money (`amount_refunded`) aren't sent to the ledger (Xero's connector skips
  overpayment refunds too: the ledger has no event for them); they're taken off the unused money in the balance check.

Balance check (pillar 1): Zoho's own `current_balance` of its `accounts_receivable` and `accounts_payable` accounts
(summed, if there are several), read with `showbalance=true` right after the last open-documents list
(`balances` phase), against what this pass read, in the base currency, as `balanceChecks` on a `balance_sheet`
`report.snapshot` (`bal:<day>`). Core's `providerBalances` (checks.ts) flags a difference over 1 minor unit as a failing
`provider_report` with both figures and both times; nothing is adjusted.
- Receivable: open invoices' `balance` (not draft, void, pending approval, rejected), less open credit notes' `balance`,
  less customer payments' unused money (detail: `amount` − `invoices[].amount_applied` − `amount_refunded`).
- Payable: open bills' `balance` (same statuses), less open vendor credits' `balance`, less vendor payments' unused
  `bcy_balance` (the list's base-currency figure).
- Foreign documents at their own `exchange_rate`, exactly (decimal, half away from zero, `toBase`); a payment by its
  `bcy_amount` / `amount`. A foreign document with no rate leaves that side "not checked", with the reason.
- Payments outside the detail window: their unused money is remembered from their last detail (cursor `unused`), and a
  payment with money left is read in detail every pass until it's used.
- Not checked (no result; the reason is in the snapshot): a module Zoho refused, a missing rate, or a read that took
  over an hour (`MAX_READ_MS`, a pass paused at the daily cap).
- Bank, cash and credit card balances are rows in the snapshot, information only, never compared: the bank feed is the
  record of money at the bank.

How it reads:
- Lists leave deleted records out and most have no modified-since filter, so every list is read whole each pass, 200 a
  page, and a scoped `listing.complete` voids what's gone.
- Customer payments, vendor payments and journals name their invoices, bills or lines only in their detail, one call
  each. The first pass reads them all; later passes only the last 3 months (`DETAIL_MONTHS`). Their ids carry the month
  (`cp:YYYY-MM:<id>`), so each month in that window gets its own exact listing and older ones are left alone.
- Paced at 1 a second. The daily cap (code 45) stops the pass with a warning and keeps its place; nothing from that
  step is sent.
- The data client is GET-only (`getOnly`). Token and revoke calls are the only POSTs, to the accounts host.
- The callback's `accounts-server` must be one of `DATA_CENTRES` (https, no path) before the code and client secret go
  to it.

Left out on purpose:
- **Profit and loss check**: Zoho documents no reports API (`/books/api/v3/reports/` is the introduction page), so
  there's no `provider_report` for Zoho Books.
- **Customer debit notes, retainer invoices and retainer payments**: not read yet. An organization that uses retainers
  may show a receivable gap (Zoho books retainer payments as customer credits).
- **Invoice and bill lines**: only on each document's detail; the list's totals are used.

To confirm on the first real organization:
- The sign of `current_balance` on liability accounts: compared as given (payables positive). If Zoho gives them
  negative, every payable check fails at once, visibly; flip it here, not in core.
- Whether the AR account includes unused customer payments as the check assumes, and how a base currency adjustment
  (revaluation, `base-currency-adjustment/`) shows: that moves Zoho's receivable off the documents' own rates.
- `exchange_rate` on credit notes: documented on vendor credits, invoices and bills but not on a credit note's list or
  detail (only on its create request); a foreign open credit note without it leaves receivable not checked.
- `unused_amount` isn't documented on the customer payments list, so unused money comes from the detail.
- `customer_payments` vs `customerpayments` as the list key (the docs show both; both are read).
- `page_context` as an object (the docs also show a one-item array; both are read).
- `vendor_name` on expenses (a search parameter in the docs, not in the sample).
- The token response's `api_domain`: not used; the API host comes from the data centre.
- Whether `status` on a journal list row is `published`/`draft` as the search parameter says.
- Canada's accounts host `accounts.zohocloud.ca` and the UAE's `accounts.zoho.ae` (from Zoho's general Multi DC
  list; the Books page lists API hosts only).
