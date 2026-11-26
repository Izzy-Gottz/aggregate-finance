---
description: How Aggregate connects to Kraken (Beta): a read-only API key it checks before connecting and on every sync, what it reads, and how to disconnect.
updated: 2026-11-13
---

# Kraken and Aggregate

**Short answer:** Aggregate reads your Kraken balances and cash ledger with a read-only API key, so you can ask your AI
about them next to your banks, cards and books. It can't trade, deposit, withdraw or move money.

**Status:** Beta. It's built to Kraken's API documentation and is still being checked with real accounts, so if a number
looks off, tell us at [support@aggregate.finance](mailto:support@aggregate.finance).

## Read-only keys only

Aggregate takes only a key that can't move money, and it checks before it connects. Kraken has no way to list what a key
can do, so Aggregate asks Kraken four questions the key should be refused:

- **Place an order?** A test order Kraken checks but never places (`validate=true`), for less than Kraken's minimum.
- **Withdraw?** Kraken's withdrawal fee lookup, which sends nothing.
- **Deposit?** Kraken's list of deposit methods, which creates no address.
- **Use Earn?** Kraken's list of Earn strategies, which allocates nothing.

If Kraken answers any of them instead of refusing, the key is refused and nothing is saved. Aggregate asks again at the
start of every sync. If a key has gained any of those rights, Aggregate stops, disconnects Kraken and stops holding the
key. The data it already brought in stays.

## Make a read-only key

1. Sign in to Kraken and open **Settings → Security → API → Create API key**. Name it "Aggregate".
2. Tick only **Query Funds**, **Query Open Orders & Trades**, **Query Closed Orders & Trades** and **Query Ledger
   Entries**. Leave every other permission off.
3. Create the key. Copy the API key and the private key, which Kraken shows only once.

## What it reads

- **Balances:** each asset you hold. Cash (USD, EUR, GBP and others) is an account in its currency. Crypto is shown with
  its exact quantity and a dollar value at Kraken's last trade price. Crypto isn't counted as cash.
- **The cash ledger:** deposits, withdrawals, the cash side of buying and selling crypto, staking and rewards paid in
  cash, and Kraken's fees on each, so your cash balance checks against Kraken's to the cent. Buying crypto counts as
  moving money into something you still own, not as spending.

Aggregate doesn't read crypto-to-crypto entries, open orders or trade history.

## Connect

1. Sign in to Aggregate at [app.aggregate.finance](https://app.aggregate.finance).
2. Open **Workspace → Connections → + Add a connection → Kraken** (marked Beta).
3. Paste the API key and the private key. Aggregate checks the key is read-only before it saves it, and stores it
   encrypted.
4. [Connect your AI](../connect-your-ai.md) to Aggregate and ask about your balances.

## How we check

Each check must come back as Kraken's `EGeneral:Permission denied`. Kraken's
[error guide](https://docs.kraken.com/api/docs/guides/spot-errors) says it means the key "does not have the
permission required for this endpoint". Our tests use the error answers Kraken documents. Permission denied passes.
An order-minimum or unknown-withdraw-key answer means the key has that right, so it's refused. Rate-limit and
temporary errors are retried later, never counted as a pass. The test order uses `validate=true`, which Kraken checks
but never places. Not yet run with a real customer key. Every check's result is logged (codes only) so a wrong refusal
shows up.

## Disconnect and delete

Disconnect Kraken in Aggregate at any time, and choose **Disconnect and delete its data** to delete what it brought in.
Then delete the key at Kraken (**Settings → Security → API → the Aggregate key → Delete**), because Kraken has no way for
an app to end its own key. Backups are kept for 25 days, so deleted data is gone from backups within 30 days.

To delete all your data, delete your workspace. See [Privacy](/privacy).

## Questions people ask

**Can my AI trade on Kraken?** No. Aggregate takes only keys that can't trade, deposit, withdraw or use Earn, checks
that on every sync, and only reads.

**What does it cost?** Aggregate is free while we're in beta. We may introduce paid plans later, and we'll let you know
before anything changes.

**Who do I contact?** [support@aggregate.finance](mailto:support@aggregate.finance).

## Related

- [What Aggregate connects](../connectors.md)
- [Known limits](limits.md)
- [Security](/security)

*Last checked 2026-11-13.*
