// Verified AI partners on the consent screen. Any app can register an OAuth client under any name, so the screen calls
// a registered name "unverified". A partner on this list is shown by OUR name for it, with its logo, only when the
// AI's request returns to that partner's own address: the redirect_uri inside the signed authorize query, which Better
// Auth has already matched against the client's registration. A client that merely names itself "Pulse" stays
// unverified; one that returns anywhere else stays unverified too.

export interface VerifiedClient {
  /** Stable key: the web shows `brand-<key>` (apps/web/src/ui/brand/<key>/). */
  key: string
  /** The name shown, and saved on the AI connection. */
  name: string
}

interface Rule extends VerifiedClient {
  /** True when the parsed return URL (already https, default port, no userinfo, query or fragment) is this partner's. */
  matches(host: string, path: string): boolean
}

/** One DNS label: letters, digits, inner hyphens; no dots. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/** Pulse hosts that are its own services, never a customer's agents. */
const PULSE_RESERVED = new Set(['sip', 'voice', 'provisioner'])
const PULSE_SUFFIX = '.agents.hqpulse.ai'
/** /v1/oauth-mcp/callback/<person>/aggregate: one segment for the person, nothing after. */
const PULSE_PATH = /^\/v1\/oauth-mcp\/callback\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/aggregate$/

/**
 * Added only with Yisrael's yes. Pulse: 2026-11-25 (its agents' MCP sign-in proxy, hermes-fleet oauth_mcp.py). Each
 * Pulse customer gets its own host, https://<org>.agents.hqpulse.ai (pulseteam is Pulse's own team); widened from
 * pulseteam alone the same day, with his yes. The bare agents.hqpulse.ai and Pulse's service hosts are not agents.
 */
const VERIFIED: Rule[] = [
  {
    key: 'pulse',
    name: 'Pulse',
    matches(host, path) {
      if (!host.endsWith(PULSE_SUFFIX)) return false
      const slug = host.slice(0, -PULSE_SUFFIX.length)
      return LABEL.test(slug) && !PULSE_RESERVED.has(slug) && PULSE_PATH.test(path)
    },
  },
]

/** The partner a redirect URI belongs to, or null. Strict: https, no port, userinfo, query or fragment; then the rule. */
export function verifiedClientFor(redirectUri: string | null | undefined, rules: Rule[] = VERIFIED): VerifiedClient | null {
  if (!redirectUri) return null
  let u: URL
  try {
    u = new URL(redirectUri)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.search || u.hash || redirectUri.includes('#') || redirectUri.includes('?')) return null
  const rule = rules.find((r) => r.matches(u.hostname, u.pathname))
  return rule ? { key: rule.key, name: rule.name } : null
}

/** The redirect_uri inside a signed authorize query (the consent page's oauth_query), or null. */
export function redirectOf(oauthQuery: string | null | undefined): string | null {
  if (!oauthQuery) return null
  try {
    return new URLSearchParams(oauthQuery).get('redirect_uri')
  } catch {
    return null
  }
}
