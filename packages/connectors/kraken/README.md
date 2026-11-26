# @agfn/connector-kraken

Kraken spot balances and the cash ledger, read with a pasted API key that is **proven read-only** at connect and at
the start of every sync. This follows Lead's rule of 2026-11-13 (Yisrael's call): hosted takes exchange keys only when
they're proven read-only.

Built from Kraken's public docs alone. It has never been run against a real account, and the fixtures are synthetic.
Hidden on hosted until `AGFN_OFFER_KRAKEN=1`. Beta (`HOSTED_BETA`).

## The read-only proof (client.ts `PROBES`, connector.ts `prove`)

Kraken has no endpoint that lists a key's permissions, so the connector proves what the key can't do. The key is refused
unless:

1. `POST /0/private/Balance` succeeds (Query Funds), and
2. each of these four answers exactly `EGeneral:Permission denied`:

| Probe | Body (besides the nonce) | Permission it tests | Why it can't move money |
|---|---|---|---|
| `AddOrder` | `ordertype=limit&type=buy&volume=0.00000001&pair=XBTUSD&price=1&validate=true` | Create & Modify Orders | `validate`: "If set to `true` the order will be validated only, it will not trade in the matching engine." The volume is also below Kraken's minimum |
| `WithdrawInfo` | `asset=XBT&key=aggregate-probe&amount=0.0001` | Withdraw Funds | "Retrieve fee information about potential withdrawals". It returns method, limit, amount and fee only |
| `DepositMethods` | `asset=XBT` | Deposit Funds | Lists deposit methods. No address is created (that's `DepositAddresses` with `new`, never sent) |
| `Earn/Strategies` | none | Earn | Lists strategies. Nothing is allocated |

Any other answer means the key holds that right, and it is refused:
- success;
- an `EOrder:*` or `EFunding:*` error;
- anything else.

A rate limit or an outage during the probes throws as itself, never as "refused". At sync, a key that gained a right throws:

```
ConnectorError('auth', …, { code: 'key_too_strong', forUser: true })
```

The server (`apps/server/src/retire.ts` `dropWriteCapableKey`, slice/key-too-strong) then:
- disconnects the connection;
- drops the key (`secret_enc = null`);
- keeps the data, and notes it in the activity log.

The client allowlist: `read()` sends only `Balance`, `BalanceEx` and `Ledgers`. Any other private method throws before a
request is made. `probe()` sends only the four fixed bodies above.

## What's read and how it maps (map.ts)

| Kraken | Aggregate |
|---|---|
| `BalanceEx` cash (ZUSD, ZEUR, USD.HOLD…) | an account in its currency, with a balance snapshot |
| `BalanceEx` crypto (XXBT, SOL.S, USDT.F…) | an `XXX` account (shown, never posted). The snapshot holds the quantity, valued in USD at the public `Ticker` last price (`c[0]`) |
| `Ledgers` cash entries | `txn.upsert` for `amount`, plus `<id>:fee` for `fee` (the balance moves by amount − fee). See the hint rules below |
| `Ledgers` crypto entries | not sent (in `XXX` they'd round and mean nothing) |

Ledger hint rules:
- trade, spend, receive, conversion, sale → `CRYPTO_TRADE`;
- staking, reward or dividend paid in → `INCOME_INTEREST_EARNED`;
- fees → `BANK_FEES`;
- deposits and withdrawals are left unhinted, so they pair with bank rows as transfers.

`TradesHistory` isn't read. The cash side of every trade is already in the ledger.

A sync cycle:
1. The probes.
2. `BalanceEx` and one `Ticker` per crypto asset.
3. `Ledgers` with `with_cursor=true`, 50 a page, newest first, following `cursor.next`.

The next cycle reads back to a week before the last one began (`start`), so a late entry is upserted under the same id.

## Docs relied on (read 2026-11-13)

- Authentication and signing, with the test vector used in kraken.test.ts: https://docs.kraken.com/api/docs/guides/spot-rest-auth
- Rate limits (Starter: counter 15, −0.33/s; Ledgers costs 2; AddOrder is on the trading limiter): https://docs.kraken.com/api/docs/guides/spot-rest-ratelimits
- BalanceEx: https://docs.kraken.com/api/docs/rest-api/get-extended-balance
- Ledgers: https://docs.kraken.com/api/docs/rest-api/get-ledgers-info
- AddOrder (`validate`): https://docs.kraken.com/api/docs/rest-api/add-order
- WithdrawInfo: https://docs.kraken.com/api/docs/rest-api/get-withdrawal-information
- Key permissions and their endpoints: https://docs.kraken.com/exchange/guides/rest/api-keys
- Terms: support.kraken.com/hc/articles/360041395271. Keys may be given to "third party service[s]" (wave 2 terms note).

## Not yet known

- Real field shapes on a live account. The fixtures are synthetic.
- Whether `Ledgers` `start` combines with `with_cursor` exactly as read here.
- Per-row rounding: a fiat entry with sub-cent decimals rounds half up per row, so the balance check would show a cent off.
