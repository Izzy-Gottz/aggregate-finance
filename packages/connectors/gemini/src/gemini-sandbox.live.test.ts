// Gemini sandbox matrix: runs the read-only check against Gemini's sandbox (api.sandbox.gemini.com) with an Auditor
// key and a Trading key, and writes only the role booleans, the verdicts and call statuses/counts to
// fixtures/redacted/sandbox-matrix.json. Skipped unless GEMINI_SANDBOX_FILE names the mode-600 KEY=VALUE file Ship's
// app-creds.sh writes outside the repo (GEMINI_SB_AUDITOR_KEY/_SECRET, GEMINI_SB_TRADER_KEY/_SECRET). Keys are never
// printed or written.
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ConnectorError, MemoryRawSink } from '@agfn/connector-sdk'
import { GeminiClient } from './client.ts'
import { createGeminiConnector, keyLevel, rolesVerdict } from './connector.ts'

const file = process.env.GEMINI_SANDBOX_FILE
const BASE = 'https://api.sandbox.gemini.com'
const FLAGS = ['isAuditor', 'isTrader', 'isFundManager', 'isAccountAdmin'] as const

function readEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/.exec(line)
    if (m) out[m[1]!] = m[2]!
  }
  return out
}
const statusOf = (e: unknown) => (e instanceof ConnectorError ? `${e.kind}${e.status ? ` ${e.status}` : ''}${e.code ? ` ${e.code}` : ''}` : 'error')

describe.skipIf(!file)('Gemini sandbox matrix (live)', () => {
  it('Auditor master key accepted, Trading master key refused; records roles and statuses only', async () => {
    const env = readEnv(file!)
    const out: Record<string, unknown> = {}
    for (const kind of ['auditor', 'trader'] as const) {
      const apiKey = env[`GEMINI_SB_${kind.toUpperCase()}_KEY`]
      const apiSecret = env[`GEMINI_SB_${kind.toUpperCase()}_SECRET`]
      if (!apiKey || !apiSecret) continue
      const row: Record<string, unknown> = { level: keyLevel(apiKey) }
      const c = new GeminiClient({ apiKey, apiSecret }, {}, BASE)
      try {
        const roles = (await c.call<Record<string, unknown>>('/v1/roles')) ?? {}
        row.roles = Object.fromEntries(FLAGS.map((f) => [f, f in roles ? roles[f] : 'missing']))
        row.hasCounterpartyId = typeof roles.counterparty_id === 'string'
        row.verdict = rolesVerdict(roles, keyLevel(apiKey))
      } catch (e) {
        row.roles = statusOf(e)
      }
      const conn = createGeminiConnector({ apiBase: BASE }, { raw: new MemoryRawSink() })
      try {
        const r = await conn.connect({ apiKey, apiSecret })
        row.connect = 'accepted'
        row.subaccounts = r.config.subaccounts ?? null
      } catch (e) {
        row.connect = `refused (${statusOf(e)})`
      }
      if (kind === 'auditor' && row.level === 'master') {
        try {
          const list = await c.call<unknown[]>('/v1/account/list')
          row.accountList = { status: 200, count: list.length, exchangeOpen: list.filter((a) => (a as { type?: string; status?: string }).type === 'exchange' && (a as { status?: string }).status === 'open').length }
          const first = (list as Array<{ account?: string; type?: string; status?: string }>).find((a) => a.type === 'exchange' && a.status === 'open')
          if (first?.account) {
            const bal = await c.call<unknown[]>('/v1/notionalbalances/usd', { account: first.account })
            row.balances = { status: 200, count: Array.isArray(bal) ? bal.length : null }
          }
        } catch (e) {
          row.accountList ??= statusOf(e)
        }
      }
      out[kind] = row
    }
    writeFileSync(new URL('../fixtures/redacted/sandbox-matrix.json', import.meta.url), JSON.stringify({ recorded: new Date().toISOString().slice(0, 10), base: 'api.sandbox.gemini.com', results: out }, null, 2) + '\n')
    expect((out.auditor as { connect?: string } | undefined)?.connect).toBe('accepted')
    expect(String((out.trader as { connect?: string } | undefined)?.connect)).toMatch(/^refused/)
  }, 60_000)
})
