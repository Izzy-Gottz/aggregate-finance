---
description: How Aggregate connects to Zoho Books (Beta): what it reads, how to connect and disconnect.
updated: 2026-11-13
---

# Zoho Books and Aggregate

**Short answer:** Aggregate reads your Zoho Books organizations, read-only, so you can ask your AI about your invoices,
bills, credit notes and payments alongside your banks, payment processors and payroll. It can't change anything in Zoho Books, and it
can't move money.

**Status:** Beta. It's built to Zoho's documentation and checks itself against Zoho's own receivables and payables
on every sync (below). If a number looks off, tell us at [support@aggregate.finance](mailto:support@aggregate.finance).

## What it reads

Aggregate asks Zoho for these read-only permissions, and no others:

| Permission | What it's for |
|---|---|
| ZohoBooks.settings.READ | Your organizations' names and currencies |
| ZohoBooks.invoices.READ | Invoices you've sent |
| ZohoBooks.customerpayments.READ | Payments customers made against them |
| ZohoBooks.bills.READ | Bills from your suppliers |
| ZohoBooks.vendorpayments.READ | What you paid against them |
| ZohoBooks.expenses.READ | Expenses you recorded |
| ZohoBooks.accountants.READ | The chart of accounts, its balances, and journals |
| ZohoBooks.creditnotes.READ | Credit notes you gave customers, and their refunds |
| ZohoBooks.debitnotes.READ | Vendor credits from your suppliers, and their refunds (Zoho files vendor credits under "debit notes") |

That's the full list: `ZohoBooks.settings.READ`, `ZohoBooks.invoices.READ`, `ZohoBooks.customerpayments.READ`,
`ZohoBooks.bills.READ`, `ZohoBooks.vendorpayments.READ`, `ZohoBooks.expenses.READ`, `ZohoBooks.accountants.READ`,
`ZohoBooks.creditnotes.READ`, `ZohoBooks.debitnotes.READ`.

Journals that touch a bank account are left out: money at your bank comes from your bank feed, so it isn't counted twice.
Draft documents and cash-basis-only journals aren't counted.

## How it checks itself

Each sync, right after reading your open invoices, bills, credit notes and payments, Aggregate reads the balances in
your Zoho Books chart of accounts and compares two of them with what it just read, in your organization's base currency
(a foreign-currency document counts at its own exchange rate):

- **Accounts receivable** in Zoho, against your open invoices less open credit notes and customer payments not yet used.
- **Accounts payable** in Zoho, against your open bills less open vendor credits and vendor payments not yet used.

If either differs by more than one cent, the company's page in Aggregate says so, with both amounts and when Zoho's was
read. Neither number is changed to make them agree. Your bank and cash balances in Zoho are kept for reference only:
your bank feed is the record of what's at the bank.

## Connect

1. In Aggregate, open **Connections**, choose **Add**, then **Zoho Books**.
2. Sign in to Zoho and approve the permissions above. Zoho accounts in every region work (US, EU, India, Australia,
   Japan, Canada, China, Saudi Arabia, UAE).
3. Each organization you belong to becomes its own connection.

## How often it updates

Every few hours. Zoho limits how many requests an app can make for an organization each day (1,000 on the free plan).
If a sync reaches that limit, it pauses and picks up where it stopped the next day; nothing is changed.

## Disconnect and delete

Disconnect Zoho Books in Aggregate at any time: open Connections, choose the connection, then Disconnect. Aggregate ends
its access at Zoho. You can also remove Aggregate in Zoho: your account's **Connected Apps** page. To delete what
Aggregate kept, choose **Disconnect and delete its data**, or delete your workspace.

## Related

- [All connections](/connectors)
- [Privacy](/privacy)
