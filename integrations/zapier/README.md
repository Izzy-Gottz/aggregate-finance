# Aggregate for Zapier

A read-only Zapier integration built on Aggregate's REST API (`/v1`, the same operations as the MCP tools; reference at
[/docs/api](https://app.aggregate.finance/docs/api)). It adds nothing to the server, and it can't record anything or
move money.

| Zapier piece | Type | Calls |
| --- | --- | --- |
| Aggregate key (+ optional server address) | API key auth | `GET /v1/whoami` |
| New Transaction | Polling trigger | `GET /v1/transactions` (newest 100; Zapier deduplicates by id) |
| New Item to Review | Polling trigger | `GET /v1/review` |
| Get Cash and Runway | Search | `GET /v1/overview?company=…` |
| Find Upcoming Payments | Search | `GET /v1/upcoming?days=…` |

Money fields are flattened for Zaps: `amount` is `"1234.56 USD"` and `amount_value` is the number `1234.56` (negative = money
out). Text written by third parties (bank memos, review questions) arrives as plain text.

## Without this integration

"MCP Client by Zapier" can already call `https://app.aggregate.finance/mcp` with an Aggregate key as a bearer token.

## Develop and test

```sh
cd integrations/zapier && npm install
npm test                      # schema check only
# Live checks against a local demo (prints a key):
npx aggregate-finance demo
AGFN_ZAPIER_TEST_KEY=agfn_live_… AGFN_ZAPIER_TEST_URL=http://127.0.0.1:8787 npm test
```

## Publish

Status (2026-11-13): registered as Zapier integration 249714 (private); 1.0.0 and 1.0.1 pushed. `npm test` and
`zapier validate --without-style` pass; the live tests pass against a local server with made-up data. Zapier Partner
Support confirmed on 2026-11-05 that a publicly accessible app qualifies, free or paid (no waitlist).

What Zapier checks, and where we stand:

| Requirement | State |
| --- | --- |
| An admin with an `@aggregate.finance` email | The Zapier developer account is the operator's `@aggregate.finance` address |
| Publicly accessible, not invite-only | Yes (open sign-up, free during beta) |
| HTTPS only; no credentials in code | Yes; the server address is https only (127.0.0.1 allowed for development) |
| Auth help text links to where the key is made (D002) | https://docs.aggregate.finance/connect-your-ai |
| Connection label: the account, never a key or the app name (D003) | `{{label}}`: who the key acts for and its companies |
| Trigger descriptions start "Triggers when" (D021); static samples (D012) | Yes |
| A live, turned-on test Zap with a successful run for every trigger and search, against production | To do, after `push` |
| A non-expiring account for integration-testing@zapier.com with every feature | To do: an Aggregate account with demo data (sign-in by email link is fine) |
| Public API docs | https://app.aggregate.finance/docs/api and `/v1/openapi.json` |
| Logo: transparent PNG, square, at least 512×512, no text | `logo.png` (1024×1024, the mark in ink) |
| Not a financial-transaction app | Read-only: no action can record or move anything |

Steps, in order:

1. The operator, once, in a terminal: `cd integrations/zapier && npx zapier-platform-cli@19.3.0 login` with the
   operator's `@aggregate.finance` Zapier account (with Google sign-in: `login --sso` and paste a deploy key from
   https://developer.zapier.com/partner-settings/deploy-keys). This stores a deploy key in `~/.zapierrc`.
2. `npx zapier-platform-cli@19.3.0 register "Aggregate"` (creates `.zapierapprc`, which git ignores), then `push`.
   The integration is private until Zapier approves it.
3. In Zapier, one Zap per trigger and search against app.aggregate.finance with a real read-only key, turned on, each
   with a successful run. Keep them.
4. The reviewer account for integration-testing@zapier.com, filled with demo data.
5. In the developer platform: the listing (name "Aggregate", category Accounting, homepage https://aggregate.finance,
   `logo.png`, the description below), then submit for review.

Description (137 characters; the CLI allows 140; Zapier's form "Aggregate is a…", no other app names): "Aggregate is a
read-only finance hub that brings a company's banks, cards, payment processors, books and payroll into one set of numbers."

Details: [docs/compliance/marketplaces.md](../../docs/compliance/marketplaces.md) §4.
