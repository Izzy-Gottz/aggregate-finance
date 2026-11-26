import { sql, type Kysely } from 'kysely'

// Amazon access audit log (docs/security/amazon-audit.md). Amazon's Data Protection Policy §2.6.1 asks for access logs
// kept at least 12 months; Yisrael chose (2026-11-13) a separate log for Amazon only, kept 13 months, while every other
// log keeps its 7-day rule. One row per Amazon access: connect, disconnect, a token exchange or refresh at Login with
// Amazon, or an SP-API call, with the operation name, the HTTP status and when. No amounts, no seller names, no IDs from
// Amazon, no tokens.
//
// No foreign key to workspaces and deleteWorkspace leaves it alone: the 12 months Amazon asks for outlast a deleted
// workspace. It carries a workspace_id, so row-level security covers it with the workspace policy automatically.
//
// Append-only on Postgres: a trigger refuses every UPDATE, and any DELETE of a row younger than 13 months (the prune in
// apps/server/src/amazon-audit.ts is the only delete). SQLite (self-host, tests) has no such guard; nothing there updates it.
const onPostgres = (db: Kysely<any>) => sql`select current_setting('server_version')`.execute(db).then(() => true, () => false)

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('amazon_audit')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('workspace_id', 'text', (c) => c.notNull())
    .addColumn('at', 'text', (c) => c.notNull())
    .addColumn('event', 'text', (c) => c.notNull())
    .addColumn('operation', 'text', (c) => c.notNull())
    .addColumn('status', 'integer')
    .execute()
  await db.schema.createIndex('amazon_audit_at_idx').on('amazon_audit').column('at').execute()
  if (!(await onPostgres(db))) return
  await sql`
    create or replace function amazon_audit_append_only() returns trigger language plpgsql as $$
    begin
      if tg_op = 'UPDATE' then raise exception 'amazon_audit is append-only'; end if;
      if old.at::timestamptz > now() - interval '13 months' then raise exception 'amazon_audit rows are kept 13 months'; end if;
      return old;
    end $$`.execute(db)
  await sql`create trigger amazon_audit_append_only before update or delete on amazon_audit for each row execute function amazon_audit_append_only()`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('amazon_audit').ifExists().execute()
  if (await onPostgres(db)) await sql`drop function if exists amazon_audit_append_only()`.execute(db)
}
