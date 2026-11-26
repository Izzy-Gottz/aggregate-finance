# Brand icons in the app

The rows in **More connections**, and connected sources, show a brand's icon only where this table says so. Every
other source keeps its letter tile.

Rules for every icon: the brand's own file, unaltered, on a white tile in both themes, the same 22px size. Nothing is
recolored, traced or redrawn. We never say "partnered with", "official" or "certified" unless that brand has granted it.
**If a brand objects, remove its icon.**

The logos in this folder are their owners' trademarks. They are used only to identify services you can connect, and
they aren't covered by this repository's AGPL license.

Terms and sources read 2026-11-01. Recheck before relying on them. Yisrael approved each decision and each download on
2026-11-01. This is a record of what we read, not legal advice.

## Shown

| Brand | File | Why it's allowed | Source of the file | Terms |
|---|---|---|---|---|
| Carta | `carta/` | Approved in Carta's production review | Supplied by Carta | Carta's review |
| Mercury | `mercury/mercury-icon.png` | Mercury's design review asked for its Media Kit mark | Mercury Partner Media Kit | Mercury's review |
| Pulse | `pulse/pulse-mark.svg` | Shown only on the AI consent screen for Pulse, a verified partner (server `verified-clients.ts`), never in the connection lists. Yisrael works at Pulse and asked for it, 2026-11-25. | Pulse's public favicon (`https://hqpulse.ai/favicon.svg`), unchanged | Yisrael's yes, 2026-11-25 |
| Shopify | `shopify/shopify-bag-monotone-black.svg` | API terms §5 license marks for telling merchants the app is compatible. Partners use the monotone version. | [shopify.com/brand-assets](https://www.shopify.com/brand-assets) | [API terms](https://www.shopify.com/legal/api-terms), [partner branding](https://help.shopify.com/en/partners/partner-program/shopify-branding) |
| Square | `square/square-icon.png` | Developer terms §5 allow Square's marks "on our terms". The documented asset is the "Built with Square" badge, which doesn't fit a tile, so the icon is implied, not stated. **To confirm with Square** (not a blocker, Yisrael 11-01). | squareup.com/apple-touch-icon.png | [Developer terms](https://squareup.com/us/en/legal/general/developers), [brand guidelines](https://developer.squareup.com/docs/brand-guidelines) |

## Shown with the drawer notice (terms silent, relying on identifying the service)

Yisrael chose "show, with notice" on 2026-11-01. The drawer says: "Logos belong to their owners and are shown only to
identify services you can connect. No endorsement implied." In US law, using a logo this way is unsettled.

| Brand | File | What the terms say | Source of the file | Terms |
|---|---|---|---|---|
| Plaid | `plaid/plaid-icon.png` | No clause on developers using Plaid's marks. Only on the row that offers Plaid; a connected bank keeps the bank icon. | plaid.com/assets/img/favicons/apple-touch-icon.png | [Terms](https://plaid.com/legal/terms-of-use/), [press](https://plaid.com/press/) |
| Deel | `deel/deel-icon.png` | No icon clause. Deel's written yes (2026-10-26) covers the wordmark, not this icon. | www.deel.com/apple-touch-icon.png | [Partner docs](https://developer.deel.com/docs/partner-get-started) |
| Ramp | `ramp/ramp-icon.png` | Its API agreement couldn't be found. | ramp.com/apple-touch-icon.png | [Press](https://ramp.com/press) |
| Stripe | `stripe/stripe-partner-badge-black.png` | Not a tile: the unaltered Stripe Partner badge under the docs connections list. No pre-approval needed (partner portal co-branding guidelines, April 2026); no crop, stretch, recolor or effects; never more prominent than our mark. The Stripe logo itself needs Stripe's written OK. | Stripe partner portal asset library (2026-11-03) | [Marks](https://stripe.com/legal/marks) |
| SimpleFIN | `simplefin/simplefin-logo.svg` | No usage terms published. | beta-bridge.simplefin.org/static/logo.svg | [Protocol](https://www.simplefin.org/protocol.html) |

## Docs connections page only (docs.aggregate.finance/connectors)

Yisrael chose "All except forbidden" on 2026-11-25 (via Ship): a logo on the docs list for every brand whose terms
don't forbid one or need a written OK, under the page's notice "Logos belong to their owners and are shown only to
identify services you can connect. No endorsement implied." Pull a logo if its owner objects. These files are mapped
in `apps/server/src/docs-shell.ts` (BRAND_FILES) only; the app's rows don't use them. Each is the brand's own square
icon from its own site, untouched. Terms read 2026-11-25; this is a record of what we read, not legal advice.

| Brand | File | What the terms say | Source of the file | Terms |
|---|---|---|---|---|
| Wefunder | `wefunder/wefunder-icon.png` | Written yes from Wefunder (2026-10-23) for its logo; no published rules for its icon. | wefunder.com/apple-touch-icon.png | [Press](https://wefunder.com/press) |
| Chargebee | `chargebee/chargebee-icon.png` | Brand guidelines set how the logo looks (clear space, colors, no stretching or effects); no permission requirement. | www.chargebee.com/static/resources/brand/apple-touch-icon.png | [Brand guidelines](https://www.chargebee.com/company/press/brand-guidelines/) |
| Gemini | `gemini/gemini-icon.png` | Brand-material page allows use if our name and logo are more prominent, the logo isn't edited, and nothing implies sponsorship. | www.gemini.com/apple-touch-icon.png | [Brand material usage](https://support.gemini.com/hc/en-us/articles/210017573-Brand-material-usage) |
| Zoho Books | `zoho-books/zoho-books-icon.png` | Trademark guidelines: follow Zoho's brand standards, less prominent than our brand, no implied affiliation, and the attribution notice in a conspicuous place. The docs page carries it: "Zoho and Zoho Books are trademarks of Zoho Corporation Private Limited and/or its affiliates." | www.zoho.com/books/books-app-logo.png | [Trademark guidelines](https://www.zoho.com/trademark-usage-guidelines.html) |

Checked on 2026-11-25 and kept as letters on the docs page:

| Brand | Why |
|---|---|
| QuickBooks | Shown on the homepage as the lockup (Yisrael 11-01, kept 11-15), but that 600×153 lockup is unreadable in a 20px tile, Intuit's co-branding guide says not to use the round ball on its own in partner lockups, and the "QuickBooks Logo Icon" its developer docs mention for space-constrained apps couldn't be found (the page is gone). Letter until Intuit's icon file is in hand. |
| WooCommerce | "You may not use the WooCommerce and Woo logos for any purpose"; plain-text name only. [Trademark guidelines](https://woocommerce.com/trademark-guidelines/) |
| FreshBooks | Terms of Service §9: marks can't be used without the owner's prior written consent. [Terms](https://www.freshbooks.com/policies/terms-of-service) |
| Coinbase | Prohibited Use Policy: no use of Coinbase's name or logo without express consent. [Policy](https://www.coinbase.com/legal/prohibited_use) |
| Kraken | Payward newsroom: no right to its trademarks or logos without Payward's express prior written permission. [Newsroom](https://payward.com/newsroom) |
| Binance.US | Its Terms of Use reportedly require BAM's prior written permission for its marks (the PDF couldn't be fetched to quote; kept as a letter). [Terms](https://www.binance.us/terms-of-use) |
| Xero | Never a logo: Xero declined to partner. |

## Letter tiles

| Brand | Why | Terms |
|---|---|---|
| Stripe | Allowed by its terms, but the official logo kit has wordmarks only, no square icon. | [Marks](https://stripe.com/legal/marks) |
| Wefunder | Terms silent, but no usable icon file is published. Its written yes covers the header logo only. | — |
| Paddle | Logo licensed only on your website for Paddle Checkout (5.1). | [Terms](https://www.paddle.com/legal/terms) |
| Polar | Logo licensed only on your website for Polar Checkout (5.1). | [Terms](https://polar.sh/legal/terms) |
| BILL | Exact reproductions as supplied, per BILL's guidelines (§12); the logo is for its Accountant Program. | [Developer terms](https://developer.bill.com/docs/bill-developer-terms) |
| QuickBooks | Logo use needs a written license; buttons are text only. Matches Intuit's app review. | [Trademarks](https://www.intuit.com/legal/trademark/) |
| Xero | Written agreement needed, and brand assets come with certification. We aren't certified. | [Platform terms](https://developer.xero.com/xero-developer-platform-terms-conditions) |
| App Store Connect | No Apple logo or icon without a written trademark license. | [Apple guidelines](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html) |
| Google Play | Badges are for marketing; other use needs Google's approval form. | [Brand guidelines](https://developer.android.com/distribute/marketing-tools/brand-guidelines) |
| Brex | Prior written approval (§5.1). | [Developer terms](https://www.brex.com/legal/developer-portal) |
| Gumroad | Marks need permission (§13.2). | [Terms](https://gumroad.com/terms) |
| Wise | Prior written consent (§11.4). | [API terms](https://wise.com/us/legal/send-money-api) |
| Harvest | No logo grant for integrators found; letter tile until terms are checked. | [Terms](https://www.getharvest.com/terms) |
| Mollie | No logo grant for integrators found; letter tile. | [User Agreement](https://www.mollie.com/legal/user-agreement) |
| Whop | No logo grant for integrators found; letter tile. | [Developer API Terms](https://whop.com/tos-developer-api/) |
| OwnerRez | No logo grant for integrators found; letter tile until terms are checked. | [Terms](https://www.ownerrez.com/support/articles/privacy-security-terms-of-service) |
| Squarespace | Its Developer Terms don't grant an integrator its logo for this use. Letter tile. | [Developer Terms](https://www.squarespace.com/developer-terms) |
| YouTube | The API Services terms don't grant an integrator its logo for this use. Letter tile. | [YouTube API Services Terms](https://developers.google.com/youtube/terms/api-services-terms-of-service) |
| Pinterest Ads | Publicity needs Pinterest's permission and the Brand guidelines weren't read. Letter tile. | Pinterest developer guidelines |
| BigCommerce | Its API Terms don't grant an integrator its logo for this use. Letter tile. | [API Terms](https://www.commerce.com/terms/api-terms/) |
| Etsy | Text only: no Etsy logo or artwork, and "Etsy" never in our app or product name (Etsy's Trademark Policy and API Terms). The required notice is in packages/connectors/etsy/README.md, and must be placed in the app before the flag goes on. Letter tile. | [Trademark Policy](https://www.etsy.com/help/article/481) |
| Kraken | No logo grant for integrators found; letter tile until Kraken's brand terms are checked. | [Brand](https://www.kraken.com/media) |
| Amazon | Text only (34's rule, 2026-11-05): no Amazon logo and no Appstore badge, which needs a listing and a grant from Amazon. Letter tile. | apps/site/logos/README.md |
| Gemini | No logo grant for integrators found (its API Agreement licenses API use, not marks). Letter tile. | [API Agreement](https://www.gemini.com/legal/api-agreement) |
| Binance.US | No logo grant for integrators found (its API docs and terms license API use, not marks). Letter tile. | [API docs](https://docs.binance.us) |
| Zeffy | No API terms and no logo grant for integrators found. Letter tile. | [API docs](https://www.zeffy.com/api/docs) |
| Wix | No logo licence for this use is confirmed. Letter tile. | [Terms of Use](https://www.wix.com/about/terms-of-use) |
| Google AdSense | Google's API terms don't grant an integrator its logo for this use. Letter tile. | [Google APIs Terms](https://developers.google.com/terms) |
| SumUp | API terms read for the licence only; no logo grant for integrators found. Letter tile until terms are checked. | [API terms](https://www.sumup.com/en-gb/terms/api/) |
| Lightspeed | No logo grant for integrators found; letter tile until terms are checked. | [API terms](https://developers.lightspeedhq.com/terms) |
| Banks | Plaid doesn't own bank logos from `/institutions/get`, and we'd need each bank's permission. | [Plaid docs](https://plaid.com/docs/api/institutions/) |

Statement files keep the document icon.
