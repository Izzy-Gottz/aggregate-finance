// The Amazon access log (docs/security/amazon-audit.md; migration 0917). Amazon's Data Protection Policy §2.6.1 asks
// for access logs kept at least 12 months and reviewed at least every two weeks. One row per Amazon access: connect,
// disconnect, a Login with Amazon token call, or an SP-API call by Amazon's operation name, with its HTTP status. No
// amounts, seller names, Amazon ids or tokens. Kept 13 months, then pruned by the nightly retention job; every other
// log keeps its 7-day rule. Reviewed with `agfn amazon-audit`.

import { sql, type Kysely } from 'kysely'
import { currentRlsContext, newId, ownerOf, withBypass } from '@agfn/db'

/** Same shape as @agfn/connector-amazon's AmazonAccess (the server doesn't depend on the connector package). */
export interface AmazonAccess {
  event: 'call' | 'token' | 'connect' | 'disconnect'
  operation: string
  status: number | null
}
export type AmazonAuditSink = (access: AmazonAccess) => Promise<void>

export interface AmazonAuditTable {
  id: string
  workspace_id: string
  at: string
  event: string
  operation: string
  status: number | null
}
type Db = Kysely<{ amazon_audit: AmazonAuditTable }>

export const AMAZON_AUDIT_KEEP_MONTHS = 13
/** No workspace in context (an operator command, a cross-workspace job): recorded under the instance marker. */
export const NO_WORKSPACE = '_'

const SAFE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

/**
 * Records one access for the workspace the call runs in (a sync job or request runs inside withWorkspace). Written
 * through the owner handle under a named bypass so a row lands even where the request's role couldn't write it; a
 * failure alerts the operator rather than failing the sync.
 */
export function amazonAuditSink(db: Kysely<any>, alert: (m: string, f: Record<string, unknown>) => void, now: () => Date = () => new Date()): AmazonAuditSink {
  return async (a) => {
    const ctx = currentRlsContext()
    const workspaceId = ctx && 'workspaceId' in ctx ? ctx.workspaceId : NO_WORKSPACE
    const row: AmazonAuditTable = {
      id: newId(),
      workspace_id: workspaceId,
      at: now().toISOString(),
      event: SAFE.test(a.event) ? a.event : 'other',
      operation: SAFE.test(a.operation) ? a.operation : 'other',
      status: Number.isInteger(a.status) ? a.status : null,
    }
    try {
      await withBypass('amazon-audit', () => (ownerOf(db) as Db).insertInto('amazon_audit').values(row).execute())
    } catch (e) {
      alert('Amazon access log write failed', { workspaceId, operation: row.operation, error: e instanceof Error ? e.message : String(e) })
    }
  }
}

/** Deletes rows older than 13 months. The only delete the table allows (its Postgres trigger refuses younger rows). */
export async function pruneAmazonAudit(db: Kysely<any>, now: Date = new Date()): Promise<number> {
  const cut = new Date(now)
  cut.setUTCMonth(cut.getUTCMonth() - AMAZON_AUDIT_KEEP_MONTHS)
  const r = await (ownerOf(db) as Db).deleteFrom('amazon_audit').where('at', '<', cut.toISOString()).executeTakeFirst()
  return Number(r.numDeletedRows ?? 0)
}

export interface AmazonAuditReview {
  from: string
  to: string
  total: number
  /** Per event + operation + status, most first. */
  counts: Array<{ event: string; operation: string; status: number | null; n: number }>
  /** Everything that wasn't a 2xx (or had no response), newest first: what the two-week review looks at. */
  unusual: AmazonAuditTable[]
}

/** The operator's review (`agfn amazon-audit`): the last `days` days, counted, with every non-2xx row listed. */
export async function reviewAmazonAudit(db: Kysely<any>, opts: { days?: number; now?: Date; limit?: number } = {}): Promise<AmazonAuditReview> {
  const now = opts.now ?? new Date()
  const from = new Date(now.getTime() - (opts.days ?? 14) * 86_400_000).toISOString()
  const to = now.toISOString()
  const d = ownerOf(db) as Db
  const counts = await d
    .selectFrom('amazon_audit')
    .select(['event', 'operation', 'status', sql<number>`count(*)`.as('n')])
    .where('at', '>=', from)
    .groupBy(['event', 'operation', 'status'])
    .orderBy(sql`count(*)`, 'desc')
    .execute()
  const unusual = await d
    .selectFrom('amazon_audit')
    .selectAll()
    .where('at', '>=', from)
    .where('event', 'in', ['call', 'token'])
    .where((w) => w.or([w('status', 'is', null), w('status', '<', 200), w('status', '>=', 300)]))
    .orderBy('at', 'desc')
    .limit(opts.limit ?? 500)
    .execute()
  const list = counts.map((c) => ({ event: c.event, operation: c.operation, status: c.status === null ? null : Number(c.status), n: Number(c.n) }))
  return { from, to, total: list.reduce((t, c) => t + c.n, 0), counts: list, unusual }
}
