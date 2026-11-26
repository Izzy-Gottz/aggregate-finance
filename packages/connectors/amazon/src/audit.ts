// Every call Aggregate makes to Amazon, reported to the server's Amazon access log (docs/security/amazon-audit.md):
// which kind of call, its HTTP status, nothing else. Never the URL, query, body, headers, tokens or anything Amazon sent.

import type { FetchLike } from '@agfn/connector-sdk'
import { AMAZON_REGION, LWA_TOKEN_URL } from './client.ts'

/** One Amazon access. `status` is null when no response came back (network error, timeout), and for connect/disconnect. */
export interface AmazonAccess {
  event: 'call' | 'token' | 'connect' | 'disconnect'
  operation: string
  status: number | null
}

export type AmazonAuditSink = (access: AmazonAccess) => void | Promise<void>

const GROUPS = /^\/finances\/v0\/financialEventGroups\/?$/
const EVENTS = /^\/finances\/v0\/financialEventGroups\/[^/]+\/financialEvents\/?$/

/** The access a request is: a Login with Amazon token call, or an SP-API operation by Amazon's own name. */
export function accessOf(input: string, init?: RequestInit): Omit<AmazonAccess, 'status'> {
  const url = new URL(input)
  if (`${url.origin}${url.pathname}` === LWA_TOKEN_URL) {
    const body = init?.body
    const grant = typeof body === 'string' || body instanceof URLSearchParams ? new URLSearchParams(body.toString()).get('grant_type') : null
    return { event: 'token', operation: grant === 'refresh_token' ? 'token.refresh' : grant === 'authorization_code' ? 'token.exchange' : 'token.other' }
  }
  if (url.origin === new URL(AMAZON_REGION.endpoint).origin) {
    if (GROUPS.test(url.pathname)) return { event: 'call', operation: 'listFinancialEventGroups' }
    if (EVENTS.test(url.pathname)) return { event: 'call', operation: 'listFinancialEventsByGroupId' }
    return { event: 'call', operation: 'other' }
  }
  return { event: 'call', operation: 'other' }
}

/**
 * Wraps the fetch every Amazon call goes through. The record is awaited (an access is logged before its result is
 * used) but its failure never fails the call: the sink reports its own errors.
 */
export function auditedFetch(inner: FetchLike, sink: AmazonAuditSink): FetchLike {
  const record = async (a: AmazonAccess) => {
    try {
      await sink(a)
    } catch {
      // The sink alerts on its own failures.
    }
  }
  return async (input, init) => {
    const what = accessOf(input, init)
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await inner(input, init)
    } catch (e) {
      await record({ ...what, status: null })
      throw e
    }
    await record({ ...what, status: res.status })
    return res
  }
}
