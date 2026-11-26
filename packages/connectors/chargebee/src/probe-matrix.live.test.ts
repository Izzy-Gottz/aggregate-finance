// The six-key matrix (Lead's design, 2026-11-13): runs the read-only probe against a real Chargebee TEST site with one
// key of each kind, and writes only what each key got back (HTTP status and api_error_code per call) to
// fixtures/redacted/probe-matrix.json. Skipped unless CHARGEBEE_MATRIX_FILE names the mode-600 file Ship's
// app-creds.sh writes outside the repo:
//   { "site": "acme-test", "keys": { "full_all": "...", "full_update": "...", "full_write": "...",
//     "readonly_all": "...", "readonly_restricted": "...", "publishable": "..." } }
// Keys are never printed or written anywhere. Only a "-test" site is accepted.
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { probeChargebeeKey, type ProbeResult } from './probe.ts'

const file = process.env.CHARGEBEE_MATRIX_FILE
const KINDS = ['full_all', 'full_update', 'full_write', 'readonly_all', 'readonly_restricted', 'publishable'] as const
const EXPECTED: Record<(typeof KINDS)[number], ProbeResult['access']> = { full_all: 'can_write', full_update: 'can_write', full_write: 'can_write', readonly_all: 'read_only', readonly_restricted: 'read_only', publishable: 'cannot_read' }

describe.skipIf(!file)('Chargebee probe matrix (live test site)', () => {
  it('records each key kind’s answers, then checks them against the design', async () => {
    const cfg = JSON.parse(readFileSync(file!, 'utf8')) as { site: string; keys: Record<string, string> }
    expect(cfg.site).toMatch(/-test$/)
    const out: Record<string, ProbeResult> = {}
    for (const kind of KINDS) {
      const key = cfg.keys[kind]
      if (key) out[kind] = await probeChargebeeKey(cfg.site, key, {})
    }
    writeFileSync(new URL('../fixtures/redacted/probe-matrix.json', import.meta.url), JSON.stringify({ recorded: new Date().toISOString().slice(0, 10), site: 'redacted-test', results: out }, null, 2) + '\n')
    for (const kind of KINDS) if (out[kind]) expect({ kind, access: out[kind]!.access }).toEqual({ kind, access: EXPECTED[kind] })
  }, 60_000)
})
