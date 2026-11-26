# Aggregate for Hermes Agent

Aggregate ([aggregate.finance](https://aggregate.finance)) puts the money of one or more companies, plus a private
Personal space, in one double-entry ledger built from your banks, cards, payment apps, books, invoices, payroll and
cap table. This package connects Hermes to Aggregate's hosted MCP server and adds a skill that maps money questions
to the right tool. It works with any model Hermes runs.

```sh
hermes plugins install aggregate
```

On first use Hermes opens a browser to sign in to Aggregate (or run `hermes mcp login aggregate`). You choose which
companies and kinds of data the connection can see, read-only or with write access, and you can pause or revoke it
any time in Aggregate under **Connect your AI**. Free during beta.

## What it does

- Answers with Aggregate's own numbers (cash, burn, runway, MRR, revenue, who owes what, bills due, payroll), which
  match what you see in the app. Missing data is reported as unknown, never as zero.
- If you allow writes, it can record what no bank shows (cash sales, paper bills, owner loans, corrections). Each
  write can be previewed first and undone for 30 days, and you can hold every write for approval in the app.
- It never moves money, pays bills or contacts anyone.

## Disclosure

- **Network:** the only network calls go to `https://app.aggregate.finance` (the MCP server and its OAuth sign-in).
  Tool results (balances, transactions, invoices and the like) come back into the model's context, so they also
  reach whichever model provider Hermes is using.
- **Hosted server:** the server is not part of the pinned code, so its tools can change without a catalog update.
- **Credentials:** sign-in is Aggregate's own OAuth with dynamic client registration; Hermes stores and refreshes
  the token. The package holds no keys and reads no files.
- **No local code:** this package is a manifest, an MCP server declaration and a skill. It runs nothing locally.

Docs: [docs.aggregate.finance](https://docs.aggregate.finance) · Privacy:
[app.aggregate.finance/privacy](https://app.aggregate.finance/privacy) · Source (AGPL-3.0):
[github.com/Izzy-Gottz/aggregate-finance](https://github.com/Izzy-Gottz/aggregate-finance)
