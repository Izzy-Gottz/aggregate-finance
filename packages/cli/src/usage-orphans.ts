// agfn usage-orphans [--apply]
// Usage rows (usage_daily, usage_samples) whose workspace was deleted: left by a daily rollup or a late sample that
// raced the deletion. Dry run by default: counts only (no workspace ids, no usage contents). --apply deletes them.
// The instance rows are never touched. Idempotent: run it again and it finds nothing.

import { usageOrphans } from '@agfn/server/usage'
import { UsageError, parseArgs, rejectUnknown, type Io } from './io.ts'
import { bootFromEnv, settleAuth, type BootFn } from './sync.ts'

export async function usageOrphansCommand(argv: string[], io: Io, bootFn: BootFn = bootFromEnv): Promise<number> {
  const args = parseArgs(argv, ['apply'])
  rejectUnknown(args, ['apply'])
  if (args.positionals.length) throw new UsageError('usage: agfn usage-orphans [--apply]')
  const apply = args.flags.get('apply') === true
  const booted = await bootFn(io)
  await settleAuth(booted)
  try {
    const r = await usageOrphans(booted.services.db, { apply })
    io.out(`${apply ? 'deleted' : 'would delete'} ${r.daily} daily row(s) and ${r.samples} sample row(s) for ${r.workspaces} deleted workspace(s)`)
    if (!apply && (r.daily || r.samples)) io.out('Dry run only. Re-run with --apply to delete them.')
    return 0
  } finally {
    await booted.shutdown()
  }
}
