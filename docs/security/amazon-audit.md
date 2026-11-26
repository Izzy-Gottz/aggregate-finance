# Amazon access log

Status: built 2026-11-13; required before Amazon is offered on live (`AGFN_OFFER_AMAZON=1`). Yisrael's decision
(2026-11-13): a separate log for Amazon only, kept 13 months; every other log keeps the 7-day rule.

## Why

Amazon's Data Protection Policy (DPP) covers all data from the Selling Partner API, not just personal data. Clauses
this log answers:

- **§2.6.1(2):** review logs in real time or at least every 2 weeks.
- **§2.6.1(5):** keep logs at least 12 months, for reference in a security incident.

## What it records

Table `amazon_audit` (migration `0917_amazon_audit.ts`) holds one row per Amazon access:

| Column | What |
|---|---|
| `workspace_id` | The workspace the access ran in (`_` when none, e.g. an operator command) |
| `at` | When (ISO time) |
| `event` | `connect`, `disconnect`, `token` (Login with Amazon) or `call` (SP-API) |
| `operation` | `token.exchange`, `token.refresh`, `listFinancialEventGroups`, `listFinancialEventsByGroupId`, `connect`, `disconnect`, or `other` |
| `status` | The HTTP status. Null when no response came back, and for connect/disconnect |

It never records the URL, query, body, headers, tokens, amounts, seller names or Amazon ids.

## How it works

- **Recording:**
  - The Amazon connector wraps the one fetch every Amazon call goes through (`auditedFetch`, `packages/connectors/amazon/src/audit.ts`). That covers SP-API calls, the code exchange and every token renewal.
  - `connect()` and `disconnect()` report themselves.
  - Boot hands the connector the sink (`amazonAuditSink`, `apps/server/src/amazon-audit.ts`). It writes through the owner handle under the named bypass `amazon-audit`.
  - A failed write alerts the operator and never fails the sync.
- **Append-only:**
  - On Postgres a trigger refuses every UPDATE, and refuses any DELETE of a row younger than 13 months.
  - The only delete is the nightly retention job (`retention.purge` → `pruneAmazonAudit`), which removes rows older than 13 months.
- **Row-level security:** it has a `workspace_id`, so the workspace policy covers it with RLS forced, like every other table (`rls.md`).
- **Workspace deletion:** `deleteWorkspace` leaves these rows (`KEPT_AFTER_DELETE`) so the 12 months outlast a deleted workspace. The rows name nothing but the workspace id. The privacy notice, trust page and security page say so.

## The two-week review

```sh
agfn amazon-audit            # last 14 days: counts by event, operation and status, then every non-2xx call
agfn amazon-audit --days 30 --json > amazon-audit.json
```

The command is read-only. Look for:
- 401/403 bursts (a revoked seller, or someone else's token);
- calls outside a sync's normal pattern;
- `other` operations (a call the connector shouldn't make);
- `_` rows that aren't operator work.

Record each review (date, who, anything found) in `docs/compliance/records/`.

## Other DPP duties (not this log)

- **§1.6.3 incident notice:** email security@amazon.com within 24 hours of detecting an incident involving Amazon data (`docs/compliance/policies/incident-response.md`).
- **§2.8 / AUP §4.7 vendor checks:** a yearly risk check on every vendor that handles Amazon data (`docs/compliance/policies/vendor-management.md`, rule 7).
- **§1.7 deletion:** Amazon data is deleted on disconnect (`ERASE_ON_DISCONNECT`), well inside 30 days.
- **§1.5 encryption in transit:** TLS 1.2 or higher.
- **§2 (personal data):** none is requested. The app has the Finance and Accounting role only, with no buyer data.
