import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The public agent-plugin packages (Hermes catalog, Claude Code, Cursor) are listed by outside catalogs that pin a
// commit of the public repo. These checks keep them pointing at the hosted server and carrying the current skill.
const root = new URL('..', import.meta.url).pathname
const read = (p: string) => readFileSync(root + p, 'utf8')
const json = (p: string) => JSON.parse(read(p)) as Record<string, any>

describe('Hermes portable package (plugins/hermes)', () => {
  it('ships the same skill as skills/aggregate', () => {
    expect(read('plugins/hermes/skills/aggregate/SKILL.md')).toBe(read('skills/aggregate/SKILL.md'))
  })

  it('declares only the hosted MCP server, over streamable HTTP', () => {
    expect(json('plugins/hermes/mcp.json').mcpServers).toEqual({
      aggregate: { type: 'streamable-http', url: 'https://app.aggregate.finance/mcp' },
    })
  })

  it('names the public repo and keeps the wording rules', () => {
    const p = json('plugins/hermes/plugin.json')
    expect(p.name).toBe('aggregate')
    expect(p.repository).toBe('https://github.com/Izzy-Gottz/aggregate-finance')
    expect(p.extensions['com.nousresearch.hermes'].servers.aggregate.trust).toBe('untrusted')
    const text = p.description + read('plugins/hermes/README.md')
    expect(text).toContain('Free during beta')
    expect(text).not.toMatch(/free forever|SOC ?2|partner/i)
  })
})

describe('Claude Code plugin text', () => {
  // The server has write tools (records:write), so the listing text may not call it read-only.
  it('names the optional write tools and never says read-only', () => {
    const text = [
      read('plugins/aggregate/README.md'),
      json('plugins/aggregate/.claude-plugin/plugin.json').description,
      json('.claude-plugin/marketplace.json').description,
    ]
    for (const t of text) {
      expect(t).not.toMatch(/read-only/i)
      expect(t).toMatch(/optional write tools/)
      expect(t).toMatch(/never moves money/)
    }
  })
})
