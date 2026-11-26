// connect() refuses a hosted database (Neon or RDS) when AGFN_PG_RLS=1 is unset: on RDS the owner has no BYPASSRLS, so
// work run without the stamp would read zero rows under forced row-level security instead of failing.
import { afterEach, describe, expect, it } from 'vitest'
import { connect } from './connect.ts'

const saved = { rls: process.env.AGFN_PG_RLS, hosted: process.env.AGFN_HOSTED }
afterEach(() => {
  for (const [k, v] of [['AGFN_PG_RLS', saved.rls], ['AGFN_HOSTED', saved.hosted]] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('connect() on hosted Postgres', () => {
  it('refuses RDS, Neon and AGFN_HOSTED=1 without AGFN_PG_RLS=1', () => {
    delete process.env.AGFN_PG_RLS
    delete process.env.AGFN_HOSTED
    expect(() => connect('postgres://u:p@db.abc123.us-east-1.rds.amazonaws.com:5432/aggregate')).toThrow(/AGFN_PG_RLS=1 is not set/)
    expect(() => connect('postgres://u:p@ep-x.us-east-1.aws.neon.tech/aggregate')).toThrow(/AGFN_PG_RLS=1 is not set/)
    process.env.AGFN_HOSTED = '1'
    expect(() => connect('postgres://u:p@localhost:5432/aggregate')).toThrow(/AGFN_PG_RLS=1 is not set/)
  })

  it('connects (lazily) with AGFN_PG_RLS=1, and to a self-hosted database without it', async () => {
    process.env.AGFN_PG_RLS = '1'
    await connect('postgres://u:p@db.abc123.us-east-1.rds.amazonaws.com:5432/aggregate').close()
    delete process.env.AGFN_PG_RLS
    delete process.env.AGFN_HOSTED
    await connect('postgres://u:p@localhost:5432/aggregate').close()
  })
})
