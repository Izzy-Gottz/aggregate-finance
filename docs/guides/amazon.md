---
description: How Aggregate connects to Amazon Seller Central (Beta): what it reads, who can connect, how settlements are checked, and how to disconnect.
updated: 2026-11-13
---

# Amazon and Aggregate

**Short answer:** Aggregate reads each settlement Amazon pays you, read-only, so you can ask your AI about your Amazon
sales, fees and payouts alongside your banks, payments and books. It can't change anything in your Amazon account, and
it can't move money.

**Status:** Beta. You can connect Amazon on the hosted app if you sell in the US store. It's built to Amazon's
documentation and is still being checked with real seller accounts, so if a number looks off, tell us at
[support@aggregate.finance](mailto:support@aggregate.finance).

## Who can connect

- **A US Seller Central account.** Aggregate reads the US store only for now (sellercentral.amazon.com).
- **The account's owner, or a user who may authorize apps for it.** Amazon asks that person to approve access.
- **Up to 25 sellers during the beta.** Amazon allows an app that isn't yet listed in its Appstore 25 seller
  authorizations. If the beta is full, Aggregate tells you when you try to connect.

## What it reads

Aggregate asks Amazon for one read-only role, Finance and Accounting, and reads your settlements through Amazon's
Finances API. For each settlement Amazon has paid you:

- sales: product, shipping and gift-wrap charges, less promotions;
- Amazon's fees: referral, fulfillment, advertising and other service fees;
- refunds, and the fees Amazon hands back on them;
- chargebacks and A-to-z claims;
- tax: marketplace tax Amazon collects and remits is kept out of your revenue;
- other adjustments, such as reimbursements and money held in reserve;
- the payout to your bank, which Aggregate matches to the deposit from your bank connection.

Each currency gets its own Amazon balance; currencies are never added together.

Aggregate doesn't read order ids, products, SKUs, store names, or anything about your buyers. The Finance and
Accounting role doesn't include buyer names, emails or addresses.

## Connect

1. Sign in to Aggregate at [app.aggregate.finance](https://app.aggregate.finance).
2. Open **Workspace → Connections → + Add a connection → Amazon** (marked Beta) and choose **Connect**.
3. Seller Central opens. Sign in if asked, then confirm that Aggregate may access your account. Aggregate never sees your
   Amazon password.
4. Amazon sends you back to Aggregate, which brings in your settlements from about the last 18 months and keeps them up
   to date.
5. [Connect your AI](../connect-your-ai.md) to Aggregate and ask about your numbers.

## How settlements are checked

A settlement is recorded only once Amazon has paid it. Before anything from it is recorded, its parts must add up
exactly to what Amazon says it paid. If they don't, the sync stops and tells you which settlement and by how much.
Nothing from that settlement is recorded, and earlier settlements stay as they were. Aggregate doesn't add a balancing
line to make the numbers match.

## Who answers, and who sees your data

Answers about your Amazon numbers come from your own AI assistant, not from Amazon. Aggregate's part is the settlement
totals it reads and checks (above). Your AI does the rest of the working out, so ask it to show its working when a
number matters.

Aggregate shares your Amazon data only with the AI assistants and agents you connect, and only to answer you. It
stores the data with its hosting providers ([Privacy](/privacy) lists them). It never shares it with other sellers or
anyone else, and never uses it to train AI models. Aggregate also logs each time it calls Amazon (when, which kind of
call, whether it worked; no amounts or names) and keeps that log 13 months, as Amazon requires.

## Disconnect and delete

Disconnect Amazon in Aggregate at any time: open Connections, choose your Amazon connection, then Disconnect. Everything
the connection brought in is deleted at once, not just hidden.

Amazon gives apps no way to end their own access, so also end it on Amazon's side: in Seller Central, open **Apps and
Services → Manage Your Apps** and choose **Disable authorization** for Aggregate.

To delete all your data, delete your workspace. See [Privacy](/privacy).

## Questions people ask

**Can my AI change my Amazon account?** No. The role Aggregate asks for only reads financial data, and Aggregate only
reads from Amazon.

**Does it work for stores outside the US?** Not yet. Only the US store works today.

**What does it cost?** Aggregate is free while we're in beta. We may introduce paid plans later, and we'll let you know
before anything changes.

**Who do I contact?** [support@aggregate.finance](mailto:support@aggregate.finance).

## Related

- [What Aggregate connects](../connectors.md)
- [Known limits](limits.md)
- [Security](/security)

*Last checked 2026-11-13.*
