// Proving a Chargebee key is read-only (Yisrael, 2026-11-13: hosted takes only keys we can PROVE are read-only).
// Chargebee has no endpoint that lists a key's rights, so Lead's design reads them from two calls that can't change data:
//
//   1. GET /subscriptions?limit=1 and GET /invoices?limit=1 must both answer 200 (a publishable key can't read them).
//   2. POST /customers/agfn-probe-<24 random chars>/update_billing_info, a customer id that can't exist. An update is the
//      write every full-access kind (All, Update, Write) may make, so all three answer 404 resource_not_found. A read-only
//      key is refused before the lookup: 403 api_authorization_failed. That is the only answer accepted. Delete and
//      create aren't used: the Update and Write kinds can't do them and would look read-only.
//
// UNVERIFIED until the six-key matrix runs against a Chargebee test site (probe-matrix.live.test.ts). Whether
// Chargebee refuses a read-only key BEFORE looking the customer up is the open question; if it looks up first, every
// key reads 404 and is refused (safe, but useless). Until the matrix passes, hosted keeps Chargebee hidden.

import { isRecord, type ConnectorDeps } from '@agfn/connector-sdk'
import { siteBase } from './client.ts'

export type ChargebeeKeyAccess = 'read_only' | 'can_write' | 'cannot_read' | 'unknown'

export interface ProbeStep {
  call: 'subscriptions' | 'invoices' | 'update_probe'
  status: number | null
  code?: string
}

export interface ProbeResult {
  access: ChargebeeKeyAccess
  steps: ProbeStep[]
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** A customer id no site has: Chargebee ids are at most 50 characters; this one is 35 and starts with our marker. */
export function probeCustomerId(random: () => number = Math.random): string {
  let s = ''
  for (let i = 0; i < 24; i++) s += ID_CHARS[Math.floor(random() * ID_CHARS.length)]
  return `agfn-probe-${s}`
}

/** Runs the probe. Never retries the POST and reads only status and api_error_code from any answer. */
export async function probeChargebeeKey(site: string, apiKey: string, deps: Pick<ConnectorDeps, 'fetch' | 'random'>): Promise<ProbeResult> {
  const send = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const auth = { authorization: `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`, accept: 'application/json' }
  const steps: ProbeStep[] = []
  const call = async (step: ProbeStep['call'], url: string, init: RequestInit): Promise<ProbeStep> => {
    let s: ProbeStep
    try {
      const res = await send(url, init)
      let code: string | undefined
      try {
        const body: unknown = await res.json()
        if (isRecord(body) && typeof body.api_error_code === 'string') code = body.api_error_code
      } catch {
        // Not JSON: status alone.
      }
      s = { call: step, status: res.status, ...(code ? { code } : {}) }
    } catch {
      s = { call: step, status: null }
    }
    steps.push(s)
    return s
  }
  const base = siteBase(site)
  for (const [step, path] of [['subscriptions', '/subscriptions?limit=1'], ['invoices', '/invoices?limit=1']] as const) {
    const s = await call(step, base + path, { method: 'GET', headers: auth })
    if (s.status !== 200) return { access: s.status === 401 || s.status === 403 ? 'cannot_read' : 'unknown', steps }
  }
  const id = probeCustomerId(deps.random)
  const p = await call('update_probe', `${base}/customers/${id}/update_billing_info`, { method: 'POST', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' }, body: '' })
  if (p.status === 403 && p.code === 'api_authorization_failed') return { access: 'read_only', steps }
  if (p.status === 404 && p.code === 'resource_not_found') return { access: 'can_write', steps }
  return { access: 'unknown', steps }
}
