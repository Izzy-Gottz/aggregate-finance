---
description: How Aggregate connects to Coinbase (Beta): a View-only API key it checks before connecting and on every sync, what it reads, and how to disconnect.
updated: 2026-11-13
---

# Coinbase and Aggregate

**Short answer:** Aggregate reads your Coinbase wallets and cash balances with a View-only API key, so you can ask
your AI about them next to your banks and books. It can't trade, send or withdraw.

**Status:** Beta. If a number looks off, tell us at [support@aggregate.finance](mailto:support@aggregate.finance).

## Read-only keys only

Aggregate asks Coinbase what the key is allowed to do when you connect, and again before every sync. The key must be
able to view and must not be able to trade or transfer. An answer that doesn't say both are off is refused.

- A key that can trade or move money is refused.
- If a key gains those rights later, Aggregate stops syncing and deletes the key. What it already brought in stays.

## What it reads

- **Crypto wallets:** how much you hold and its dollar value at Coinbase's price when it synced. Crypto isn't cash in
  the books.
- **Cash wallets** (USD and the like): their transactions, with the balance checked against Coinbase's.

Buying crypto from a cash wallet counts as an asset at what you paid, so the books show what you put into crypto, not a
gain or loss. See [known limits](limits.md#crypto).

## Make a View-only key

1. Sign in to the [Coinbase Developer Platform](https://portal.cdp.coinbase.com/projects/api-keys) with your Coinbase
   account and open **API Keys**.
2. Create a **Secret API key** named "Aggregate" with only the **View** permission.
3. Copy the key name (or ID) and the private key. The private key is shown only once.

## Connect

1. Sign in to Aggregate at [app.aggregate.finance](https://app.aggregate.finance).
2. Open **Workspace → Connections → + Add a connection → Coinbase** (marked Beta).
3. Paste the key name and private key. Aggregate checks the key's permissions before it saves it, and stores it
   encrypted.
4. [Connect your AI](../connect-your-ai.md) to Aggregate and ask about your numbers.

## How we check

Coinbase's `key_permissions` call reports `can_view`, `can_trade` and `can_transfer` for the key itself. Our tests
cover a View-only key, a trading key, and answers that leave a field out (refused). Not yet run with a real customer
key.

## Disconnect and delete

Disconnect Coinbase in Aggregate at any time, and choose **Disconnect and delete its data** to delete what it brought
in. Then delete the key in the Coinbase Developer Platform. Backups are kept for 25 days, so deleted data is gone from
backups within 30 days.

## Questions people ask

**Can my AI trade or move my crypto?** No. Aggregate accepts only a key that Coinbase says can't trade or transfer,
and it checks again on every sync.

**What does it cost?** Aggregate is free while we're in beta. We may introduce paid plans later, and we'll let you know
before anything changes.

## Related

- [What Aggregate connects](../connectors.md)
- [Known limits](limits.md)
- [Security](/security)

*Last checked 2026-11-13.*
