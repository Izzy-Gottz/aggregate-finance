// agfn amazon-audit [--days N] [--json]
// The Amazon access log's review (docs/security/amazon-audit.md): Amazon's Data Protection Policy §2.6.1 asks for the
// logs reviewed at least every two weeks. Prints the last N days (default 14) counted by event, operation and status,
// then every call that wasn't a 2xx. --json prints the same as JSON for a file. Read-only. Rows hold no amounts, names
// or Amazon ids; the workspace id is the only identifier.

import { reviewAmazonAudit } from '@agfn/server/amazon-audit'
import { UsageError, parseArgs, rejectUnknown, type Io } from './io.ts'
import { bootFromEnv, settleAuth, type BootFn } from './sync.ts'

const USAGE = 'usage: agfn amazon-audit [--days N] [--json]'

export async function amazonAuditCommand(argv: string[], io: Io, bootFn: BootFn = bootFromEnv): Promise<number> {
  const args = parseArgs(argv, ['json'])
  rejectUnknown(args, ['days', 'json'])
  if (args.positionals.length) throw new UsageError(USAGE)
  const d = args.flags.get('days')
  const days = d === undefined ? 14 : Number(d)
  if (d === true || !Number.isInteger(days) || days < 1 || days > 400) throw new UsageError(`--days takes a whole number from 1 to 400. ${USAGE}`)
  const booted = await bootFn(io)
  await settleAuth(booted)
  try {
    const r = await reviewAmazonAudit(booted.services.db, { days })
    if (args.flags.get('json') === true) {
      io.out(JSON.stringify(r, null, 2))
      return 0
    }
    io.out(`Amazon access log, ${r.from.slice(0, 10)} to ${r.to.slice(0, 10)}: ${r.total} access(es)`)
    for (const c of r.counts) io.out(`  ${String(c.n).padStart(6)}  ${c.event.padEnd(10)} ${c.operation.padEnd(30)} ${c.status ?? '-'}`)
    io.out(r.unusual.length ? `Not 2xx (${r.unusual.length}, newest first):` : 'Every call answered 2xx.')
    for (const u of r.unusual) io.out(`  ${u.at}  ${u.workspace_id}  ${u.event} ${u.operation} ${u.status ?? 'no response'}`)
    return 0
  } finally {
    await booted.shutdown()
  }
}
