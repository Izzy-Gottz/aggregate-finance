# @agfn/connector-gemini

A Gemini exchange account, read-only: balances (crypto as quantities with Gemini's own dollar value), fiat
deposits and withdrawals, and trades against a fiat currency. Built from Gemini's developer docs alone (read
2026-11-13); **not yet run against a real account**. Hosted waits for `AGFN_OFFER_GEMINI=1` after a real connect.

## Read-only, proven

Lead's rule (2026-11-13): hosted takes an exchange key only when it's proven read-only at connect, re-checked on every
sync, and refused otherwise.

- **The key.** Account-level (`account-…`) or master (`master-…`, what a Gemini group account issues), with the
  **Auditor** role alone. Gemini: "The Auditor role is read-only and cannot be combined with other roles"
  ([Roles](https://developer.gemini.com/roles)). Account-scoped keys are recommended where Gemini offers them.
- **Master keys.** `/v1/roles` must give `isAuditor: true` and `isTrader`, `isFundManager`, `isAccountAdmin` each
  exactly `false`; a missing or non-boolean flag is refused (connect) or stops the sync (transient).
  `counterparty_id` is allowed here (the spec's master example has it) and still refuses an `account-` key.
  At the start of each run the key lists the group (`POST /v1/account/list`, "Required … a Master level key"; OAuth
  scope `account:read`; the docs name no role, and the sandbox Auditor master key gets 200). Only open `exchange`
  subaccounts are read; each private call sends `account` ("Required for Master API keys"), and each subaccount is
  its own set of accounts (`gemini:<account>:USD`, "Gemini <name> USD"). A master key reads the whole group.
- **Nonces.** Unix seconds, strictly increasing per key in this process: the sandbox answered `InvalidNonce` ("did
  not strictly increase") to three calls in one second, so a second call in the same second waits for the next.
- **Sandbox evidence (2026-11-13).** `gemini-sandbox.live.test.ts` against api.sandbox.gemini.com with two master
  keys: Auditor-only → roles all exact booleans, verdict ok, connect accepted, account list 200 (1 open exchange
  account), balances 200; Trading-only → verdict too_strong, connect refused. Recorded in
  `fixtures/redacted/sandbox-matrix.json` (role flags and statuses only).
- **The proof.** `POST /v1/roles` returns `{ isAuditor, isFundManager, isTrader }`; master keys add `isAccountAdmin`
  and `counterparty_id` ([REST spec](https://developer.gemini.com/specs/openapi/rest.yaml), operation `getRoles`).
  - The rule: `isAuditor` true and every other flag false, else refused.
  - It runs at connect, before anything else is read, and at the start of every sync call.
- **A key that gains a role.** The sync throws `auth` with code `key_too_strong`. The server (boot.ts → retire.ts)
  stops the connection and drops the stored key; the data stays.
- **The client** sends only these calls; anything else throws before a byte leaves (`READ_ENDPOINTS`):
  - signed POSTs that only read: `/v1/roles`, `/v1/account/list`, `/v1/notionalbalances/usd`, `/v1/mytrades`,
    `/v2/transfers`;
  - the public `GET /v1/symbols`.

## Sign-in (OAuth), first when configured

Set `GEMINI_CLIENT_ID` / `GEMINI_CLIENT_SECRET` (a confidential client) and the connect screen offers sign-in first; a
pasted key stays the alternative. Source: [OAuth](https://developer.gemini.com/authentication/oauth), read 2026-11-13,
and each host's `/.well-known/oauth-authorization-server`.

- **Hosts.** Authorize `GET {base}/auth`, token and refresh `POST {base}/auth/token`, revoke
  `POST {base}/auth/token/revoke`. `base` is `https://exchange.gemini.com`, or `GEMINI_OAUTH_BASE`
  (staging: `https://exchange.sandbox.gemini.com`). REST calls go to the matching `api.` host
  (`api.sandbox.gemini.com`), or `GEMINI_API_BASE`.
- **Scopes.** Exactly `account:read,balances:read,history:read`: "A comma separated list of scopes". The chart maps
  `/v1/notionalbalances/:currency` to `balances:read`, `/v1/mytrades` and `/v2/transfers` to `history:read`, and
  `/v1/account` to `account:read`. None can trade, deposit or withdraw: those are `orders:create`, `crypto:send`,
  `banks:create`, `addresses:create` and `clearing:create`.
- **The proof.** The token response's `scope` must name only those three, and all three, at connect and on every
  refresh. More → refused at connect, or dropped at sync with `key_too_strong`. None or missing one → refused. A
  grant's scopes don't change in its lifetime, so no extra call is made per sync.
- **Calls.** `Authorization: Bearer <access_token>`, plus the base64 JSON payload in `X-GEMINI-PAYLOAD`, which "on
  OAuth do not require a nonce". OAuth apps are "limited to the scopes in the following chart", which lists neither
  `/v1/roles` nor `/v1/account/list`. So a token never calls them (the client refuses before sending), sends no
  `account`, and reads the one account it was granted. The REST spec files `/v1/account/list` under `account:read`;
  the chart doesn't, so it stays key-only until a sandbox sign-in shows otherwise.
- **Tokens.** Access tokens last 24 hours. Refresh tokens "never expire, however they are one-time use only", so
  each new pair is saved (`deps.saveSecret`) before any read. Disconnect revokes the refresh token (RFC 7009).
- **Review.** "Gemini reviews your registered application before activating it in production." The staging app
  ("Aggregate (staging)", sandbox) has one redirect: `https://staging.aggregate.finance/api/connectors/gemini/callback`.
  Gemini allows one redirect per app, so live needs its own production app.

## Signing

Per [API key authentication](https://developer.gemini.com/authentication/api-key):
- The body is empty (`Content-Length: 0`, `Content-Type: text/plain`, `Cache-Control: no-cache`).
- The JSON payload `{ request, nonce, … }` is base64 in `X-GEMINI-PAYLOAD`.
- `X-GEMINI-SIGNATURE` is `hex(HMAC_SHA384(base64(payload), secret))`.
- The nonce is Unix seconds, so the key must use Gemini's **time-based nonce** (±30 s of server time). An
  `InvalidNonce` answer tells the person to make a key that uses one.
- Signed requests aren't retried in-process, because a retry would resend the same nonce.

## What a sync reads

| Stage | Call | Notes |
|---|---|---|
| accounts | `POST /v1/notionalbalances/usd` | One account per currency held (or held before). Fiat (USD, EUR, GBP, SGD, CAD, AUD, HKD) in its own currency; crypto as `XXX` with a holding valued at `amountNotional` |
| transfers | `POST /v2/transfers` | 50 a page, walked forward by `timestamp`, 1 request per 5 s ([rate limits](https://developer.gemini.com/rate-limit)). Reads from a week before the last cycle's newest. Fiat rows only: Deposit, Withdrawal, Reward, AdminCredit, AdminDebit |
| trades | `POST /v1/mytrades` per pair | 500 a page, walked forward as the spec's "How to retrieve your trade history" describes. Trades carry no symbol, so each spot pair quoted in fiat (`btcusd`, `btceur`; not GUSD pairs or perpetuals) is its own walk. Every such pair is scanned once a day; in between, only pairs whose base is held, was held, or has traded |

How a trade lands on a fiat account:
- A buy pays price × amount, plus the fee when it's charged in that fiat. A sell receives price × amount, less the fee.
- The math is exact decimal.
- It's marked `CRYPTO_TRADE`, so it posts to Other assets.
- A trade Gemini fully broke (`break: "full"`) is void.

## Open questions (the docs leave them open; check on the first real account)

- `/v2/transfers` is assumed to walk forward by `timestamp` the same way `/v1/mytrades` does. The spec says only "Only
  return transfers after this timestamp" with a page limit.
- It's not known whether a transfer's `amount` is gross or net of `feeAmount`, so transfer fees aren't booked. The
  balance snapshot is Gemini's own number and always wins: a difference shows instead of being patched.
- Gemini says `/v2/transfers` "does not currently show cancelled advances, returned outgoing wires or ACH
  transactions". Those show as a difference against the snapshot.

## Terms

- The wave-2 verdict is OK (`~/aggregate-drafts/partners/wave2-terms-2026-11-13.md`): Gemini's support pages
  recommend the Auditor role for tax and accounting tools.
- The [API Agreement](https://www.gemini.com/legal/api-agreement) asks users to keep keys confidential. Aggregate
  stores the key envelope-encrypted, like every secret.
- No logo grant was found, so it gets a letter tile.
