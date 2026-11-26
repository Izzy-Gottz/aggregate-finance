# How Aggregate uses Etsy data

The term 'Etsy' is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.

Aggregate is a bookkeeping tool for one seller's own money. With Etsy, it checks that what Etsy paid out from your shop
matches the deposits that reached your own bank. This page says exactly what the Etsy connection reads, what it keeps,
how it's kept apart from everyone else's data, and how to end it. It only reads: it can't create or change listings,
orders or messages, and it can't move money.

## The permissions it asks for

You connect with "Sign in with Etsy" (OAuth 2.0 with PKCE). Aggregate asks for exactly two read-only permissions:

| Permission | What it's used for |
| --- | --- |
| `transactions_r` | Your shop's payment account entries: sales, Etsy's fees, refunds, the sales tax Etsy collects and remits, and deposits to your bank. |
| `shops_r` | Your shop's id, name and currency. |

It never asks for `email_r`, `address_r`, `profile_r` or any permission that writes. If Etsy grants anything other than
those two permissions, Aggregate doesn't save the connection.

## The calls it makes

Every call is a GET. The connection refuses any other kind of request before it's sent. The only exception is Etsy's
own sign-in token exchange.

- `GET /v3/application/users/me`: your user id and shop id, to find your shop.
- `GET /v3/application/shops/{shop_id}`: only `shop_name` and `currency_code`.
- `GET /v3/application/shops/{shop_id}/payment-account/ledger-entries`: your payment account entries. The first sync
  reads the last 365 days, and later syncs read from a day before the previous one.

## What it keeps

For each payment account entry: Etsy's ids for the entry, its ledger and the order or payment it belongs to; its amount,
the running balance after it, the currency and date; and the kind of entry. From your shop: its name (to label the
connection) and its currency.

## What it never reads into anything or keeps

- **Buyer emails.** Aggregate doesn't ask for access to buyer emails, never calls an endpoint that returns them, and never
  stores one. `buyer_email` doesn't appear anywhere in the Etsy connection's code.
- **Anything else about buyers:** no names, addresses, messages or buyer ids. Aggregate never reads Etsy's Payment or
  Receipt objects.
- **Free text:** each entry's `description` and its `payment_adjustments` (refund details with a user id and a reason)
  are skipped when it's read and never kept.
- **Listings, inventory and reviews.** The connection doesn't read them.

## Each seller's data is kept apart

- Your Etsy data belongs to your own Aggregate workspace. Every database table that holds it carries the workspace it
  belongs to, and Postgres row-level security, forced on each of those tables, lets a request see only its own
  workspace's rows. This is a second lock behind the app's own checks, so a mistake in a query returns nothing instead of
  another seller's data.
- No other seller or account can see your Etsy data, and Aggregate never combines one seller's data with another's.
- It's used only to show you your own payouts, fees and deposits. You can ask any AI assistant or agent you connect to
  your own Aggregate about your own books. It never sees anyone else's.
- Never sold, and never used to train AI models ([privacy policy](/privacy)).
- You sign in to Etsy yourself, and Aggregate never sees your Etsy password. The access Etsy gives Aggregate is stored
  encrypted.

## How fresh it is (the 24-hour rule)

- Aggregate reads Etsy about every hour.
- If Etsy data hasn't synced successfully for more than 24 hours, current Etsy figures (your Etsy balance, and totals for
  the current period) are marked out of date and left out until the next successful sync.
- Closed past months stay as recorded.

## Disconnecting, and what gets deleted

- **In Aggregate:** open Connections, choose your Etsy connection, then Disconnect. Everything the connection brought in is
  deleted at once, not just hidden: its entries and everything posted from them, and the copies of Etsy's responses kept for
  checking. Its Etsy balance accounts are removed. The access Etsy gave Aggregate is deleted too. The activity log keeps a line
  saying the connection was removed, with no Etsy figures in it.
- **On Etsy's side:** Etsy has no way for an app to end its own access, so Aggregate tells you where to do it. In Etsy, open
  Shop Manager → Apps (or Account settings → Apps), find Aggregate and choose Revoke. Revoking there stops every sync
  right away. At the next renewal of its access (within a couple of hours), Etsy refuses it and Aggregate deletes everything
  the connection brought in, as a disconnect would. The same happens if the connection goes 90 days without renewing.
  Disconnecting in Aggregate deletes it at once.
- **Deleting your Aggregate account** deletes all of it.

## Questions

Email support@aggregate.finance. Also see the [privacy policy](/privacy), [terms](/terms) and [security](/security).
