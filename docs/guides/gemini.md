---
description: How Aggregate connects to Gemini (Beta): sign in with Gemini or an Auditor-only key, what it reads, how access is checked, and how to disconnect.
updated: 2026-11-13
---

# Gemini and Aggregate

**Short answer:** Aggregate reads your Gemini balances, cash deposits and withdrawals, and trades with read-only
access, so you can ask your AI about them next to your banks and books. It can't trade, deposit or withdraw.

**Status:** Beta. It's built to Gemini's documentation and is still being checked with real accounts, so if a number
looks off, tell us at [support@aggregate.finance](mailto:support@aggregate.finance).

## Sign in with Gemini

Where the connect screen offers **Sign in with Gemini**, use it. Aggregate asks Gemini for three read permissions
only: account details, balances, and history (trades and transfers). None of them can trade, deposit or withdraw.
Gemini tells Aggregate what it granted, and Aggregate checks it when you connect and every time the sign-in renews. If
the grant ever carries anything more, Aggregate refuses it, or stops syncing and disconnects it, and keeps the data it
already brought in. A sign-in reads the one Gemini account you approve.

Gemini reviews each app before it's offered for real accounts, so until Gemini approves Aggregate's, connect with an
Auditor key below.

## Read-only keys only

Aggregate accepts a Gemini key only if it has the **Auditor** role and nothing else. Gemini's Auditor role is
read-only and can't be combined with other roles. Aggregate checks the key's roles with Gemini when you connect, and
again every time it syncs.

- A key with any other role (Trader, Fund Manager, Administrator) is refused.
- If a key gains one later, Aggregate stops syncing and deletes the key. What it already brought in stays.

## What it reads

- **Balances:** each currency you hold. Crypto shows as a quantity with Gemini's dollar value. Dollars and other cash
  show as money.
- **Deposits and withdrawals** of dollars and other cash, and rewards paid in cash.
- **Trades** against dollars, euros, pounds or Singapore dollars, so each buy or sell shows on the cash side.

Crypto deposits and withdrawals show in the balances, not as rows. Buying and selling crypto moves money into or out of
crypto you still own, so it isn't counted as spending or income.

## Make an Auditor key

1. In Gemini, open **Settings → API → Create API key**. If Gemini lets you choose an account, choose it: an
   account-scoped key is the narrowest.
2. Change the role from **Trader** to **Auditor**.
3. Choose **Time-based nonce**.
4. Copy the API key (it starts `account-` or `master-`) and the API secret. The secret is shown only once.

**Group accounts.** If your Gemini account is a group, Gemini may offer only a master key (it starts `master-`).
Aggregate accepts a master key with the Auditor role alone. It's still read-only, but it covers the whole group: a
master key lets Aggregate read every subaccount in the group. Each open subaccount shows up as its own set of
accounts, named "Gemini <subaccount> USD" and so on.

## Connect

1. Sign in to Aggregate at [app.aggregate.finance](https://app.aggregate.finance).
2. Open **Workspace → Connections → + Add a connection → Gemini** (marked Beta).
3. Choose **Sign in with Gemini** if it's offered, or paste the key and secret. Aggregate checks the access is
   read-only before it saves it, and stores it encrypted.
4. [Connect your AI](../connect-your-ai.md) to Aggregate and ask about your numbers.

## How we check

Gemini's roles call reports each role as true or false. We tested the check against Gemini's sandbox on 2026-11-13
with two master keys: an Auditor-only key was accepted and could list its group and read balances, and a
Trading-only key was refused. Our tests also cover account keys, a missing or unclear answer (refused), and a key
that gains a role (dropped at the next sync). For sign-in, the tests cover a grant with any extra permission (refused,
or dropped at the next renewal), a grant that doesn't say what it covers (refused), and renewals.

## Disconnect and delete

Disconnect Gemini in Aggregate at any time, and choose **Disconnect and delete its data** to delete what it brought
in. For a sign-in, Aggregate also ends its access at Gemini. For a key, delete it in Gemini (**Settings → API**),
because Gemini has no way for an app to end someone's key.
Backups are kept for 25 days, so deleted data is gone from backups within 30 days.

To delete all your data, delete your workspace. See [Privacy](/privacy).

## Questions people ask

**Can my AI trade or move my crypto?** No. Aggregate accepts only read access: a sign-in with the three read
permissions, or an Auditor key, which Gemini makes read-only. It checks again on every sync.

**What does it cost?** Aggregate is free while we're in beta. We may introduce paid plans later, and we'll let you know
before anything changes.

**Who do I contact?** [support@aggregate.finance](mailto:support@aggregate.finance).

## Related

- [What Aggregate connects](../connectors.md)
- [Known limits](limits.md)
- [Security](/security)

*Last checked 2026-11-13.*
