# @agfn/connector-binanceus

A Binance.US account, read-only: the USD balance, crypto balances (quantities valued at Binance.US's last price on
their USD pair), and trades against US dollars. Built from [docs.binance.us](https://docs.binance.us) alone (read
2026-11-13). Not yet run against a real key. The check fails closed, so hosted offers it as Beta behind
`AGFN_OFFER_BINANCEUS=1` (Yisrael, 2026-11-13: no shadow mode). Self-hosted runs the same checks.

## The read-only check

Lead's rule (2026-11-13): an exchange key is taken only when it's proven read-only at connect, re-checked on every
sync, and refused otherwise. Binance.US has no call that reads a key's own restrictions (no `apiRestrictions`), so the
check has two steps, both from the docs and both failing closed:

1. **`GET /api/v3/account`** must answer `canTrade === false` and `canWithdraw === false`. Missing, non-boolean or
   `true` is refused. The docs describe this call only as "current account information" and **don't say these flags
   reflect the key rather than the account**. If they're account-level, `false` still means nothing on the account can trade or withdraw; a read-only
   key on an account with them on is refused (a safe false refusal).
2. **`POST /api/v3/order/test`** with `BTCUSD`, `BUY`, `MARKET`, quantity `0.00000001` (below every pair's minimum).
   The docs say this endpoint "creates and validates a new order but does not send it into the matching engine".
   Only error **-2015** ("Invalid API-key, IP, or permissions for action.") counts as "can't trade". A success means
   it can. Any other code (including a filter failure), status or network error is unknown and refused. That a
   no-trade key gets -2015 here comes from the docs' error table; it hasn't been observed.

It runs at connect (step 2 only after step 1 passes) and on the first page of every sync run, not on later pages.

- At connect: can trade or withdraw → refused; can't read → refused; unknown → refused.
- At sync: can trade or withdraw → `auth` with code `key_too_strong`; the server (boot.ts → retire.ts) stops the
  connection and drops the stored key, keeping the data. Can't read → `auth`. Unknown → `transient`.

What the real-key test must show: a key without trading and withdrawals returns `canTrade: false`,
`canWithdraw: false` and -2015 from the order test, and a key with either right turned on fails.

## The client

Signed calls: `timestamp`, `recvWindow`, then the call's parameters, as a query string signed with
`hex(HMAC_SHA256(query, secret))`, key in `X-MBX-APIKEY`. Only these calls are sent; anything else throws before a
request leaves (`ENDPOINTS`):

- signed GETs: `/api/v3/account`, `/api/v3/myTrades`;
- the signed `POST /api/v3/order/test` (the check only, never retried);
- public GETs: `/api/v3/exchangeInfo`, `/api/v3/ticker/price`.

## What a sync reads

| Stage | Call | Notes |
|---|---|---|
| accounts | the check's `GET /api/v3/account`, `GET /api/v3/ticker/price`, and `GET /api/v3/exchangeInfo` once a day | One account per asset held (or held before), free + locked. USD as money; crypto as `XXX` with a holding valued at its `<ASSET>USD` price (never USDT/USDC) |
| trades | `GET /api/v3/myTrades` | Per USD pair whose base is held, was held, or has traded; walked forward by `fromId`, 1,000 a page |

## Not read

- **Deposits and withdrawals** (`/sapi/v1/fiatpayment/query/*/history`, `/sapi/v1/capital/*/history`): the documented
  responses carry no date, so the rows can't be dated. The USD balance snapshot is Binance.US's own number and always
  wins, so cash moved in or out shows as a difference, never patched over.
- A pair whose base was sold out before the first sync isn't walked (no balance to find it by).
