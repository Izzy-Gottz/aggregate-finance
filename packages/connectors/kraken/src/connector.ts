// Kraken connector: a person's or company's Kraken spot balances and cash ledger, with a read-only API key.
//
// Lead's rule (2026-11-13, Yisrael's call): a pasted exchange key is taken only when it's PROVEN read-only, at connect
// and again at the start of every sync. Kraken can't list a key's permissions, so the proof is four probes that can't
// move money (client.ts PROBES): each must answer "EGeneral:Permission denied". A key that can trade, withdraw, deposit
// or use Earn is refused at connect; one that gains any of those later stops the sync with code 'key_too_strong', and
// the server disconnects the connection and drops the key (apps/server/src/retire.ts dropWriteCapableKey).
//
// A sync cycle: "accounts" (the probes, BalanceEx, a dollar price per crypto asset; one account and snapshot per balance
// that holds something or did before), then "ledger": Ledgers pages (50 each, newest first, cursor pagination) back to a
// week before the last cycle began, so a late change is re-read and upserted under the same id.

import type { ConnectBegin, Connector, ConnectionRef, ConnectorDescription, ConnectorHealth, NormalizedEvent, SyncResult } from '@agfn/contracts'
import { ConnectorError, cursorCodec, healthFromError, isRecord, isoTimestamp, requireSecret, str, systemClock, type Clock, type ConnectorDeps } from '@agfn/connector-sdk'
import { KrakenClient, PROVIDER, type KrakenKey, type ProbeRight } from './client.ts'
import { mapAccount, mapBalance, mapLedger, parseAsset, usdPair, type KrakenLedgerEntry } from './map.ts'

export type KrakenSecret = KrakenKey

export interface KrakenOptions {
  deps: ConnectorDeps
  /** API base override (tests). */
  apiBase?: string
}

interface KrakenCursor {
  stage: 'accounts' | 'ledger'
  /** Ledgers cursor for the next page (null: the first). */
  next: string | null
  /** Unix seconds; entries at or before it aren't read this cycle (null: everything). */
  since: number | null
  /** When this cycle began. */
  started: string
  /** Balance keys sent before (an emptied crypto balance still gets its zero snapshot). */
  seen: string[]
}

const isCursor = (v: unknown): v is KrakenCursor =>
  isRecord(v) && (v.stage === 'accounts' || v.stage === 'ledger') && (v.next === null || typeof v.next === 'string') && (v.since === null || typeof v.since === 'number') && typeof v.started === 'string' && Array.isArray(v.seen)
const isSecret = (v: unknown): v is KrakenSecret => isRecord(v) && typeof v.apiKey === 'string' && typeof v.apiSecret === 'string'

export const MAPPING_VERSION = 1
const codec = cursorCodec<KrakenCursor>(PROVIDER, MAPPING_VERSION, isCursor)
const OVERLAP_S = 7 * 86_400

export const KRAKEN_READ_ONLY = "Read-only keys only. Aggregate checks the key's permissions and refuses any key that can trade, deposit or withdraw."
const RIGHT_NAMES: Record<ProbeRight, string> = { trade: 'create orders', withdraw: 'withdraw funds', deposit: 'deposit funds', earn: 'use Earn' }
const rightsText = (r: ProbeRight[]) => r.map((x) => RIGHT_NAMES[x]).join(', ')
export const krakenKeyTooStrong = (r: ProbeRight[]) =>
  `This Kraken key can ${rightsText(r)}. Aggregate only takes read-only keys: make a new key with only Query Funds, Query Open Orders & Trades, Query Closed Orders & Trades and Query Ledger Entries ticked, and paste that one.`
export const krakenKeyGainedRights = (r: ProbeRight[]) =>
  `This Kraken key can now ${rightsText(r)}, so Aggregate stopped syncing and disconnected Kraken without using it. Delete that key at Kraken, make a new read-only one and connect again.`
export const KRAKEN_NOT_REVOKED = 'Delete the API key at Kraken too: Settings → Security → API → the Aggregate key → Delete.'

export function createKrakenConnector(opts: KrakenOptions): Connector & { begin(): Promise<ConnectBegin> } {
  const { deps } = opts
  const clock: Clock = deps.clock ?? systemClock
  const client = (s: KrakenSecret) => new KrakenClient(s, deps, opts.apiBase)

  const description: ConnectorDescription = {
    key: PROVIDER,
    name: 'Kraken',
    group: 'other',
    provides: ['balances', 'transactions'],
    freshness: 'updates every few hours',
    auth: 'api_key',
    dataVersion: MAPPING_VERSION,
  }

  /** The read-only proof. Throws for a key that can move or commit money: at connect plainly, at sync as key_too_strong. */
  async function prove(c: KrakenClient, during: 'connect' | 'sync'): Promise<void> {
    // (a) The key reads: a failure here is the read's own error (bad key, missing Query Funds).
    await c.read('Balance')
    const rights = await c.probe()
    if (!rights.length) return
    if (during === 'connect') throw new ConnectorError('invalid_input', krakenKeyTooStrong(rights), { provider: PROVIDER, forUser: true, code: 'key_too_strong' })
    throw new ConnectorError('auth', krakenKeyGainedRights(rights), { provider: PROVIDER, forUser: true, code: 'key_too_strong' })
  }

  async function accountsPage(conn: ConnectionRef, c: KrakenClient, prev: KrakenCursor | null): Promise<SyncResult> {
    await prove(c, 'sync')
    const at = isoTimestamp(clock.now())
    const seen = new Set(prev?.seen ?? [])
    const balances = await c.read<unknown>('BalanceEx')
    if (!isRecord(balances)) throw new ConnectorError('transient', 'Kraken sent balances Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })
    const events: NormalizedEvent[] = []
    const warnings: string[] = []
    let unpriced = 0
    for (const [key, v] of Object.entries(balances).sort(([x], [y]) => x.localeCompare(y))) {
      const qty = isRecord(v) ? str(v.balance) : undefined
      if (!qty || !/^-?\d+(\.\d+)?$/.test(qty)) continue
      const a = parseAsset(key)
      const zero = !/[1-9]/.test(qty)
      if (!a.fiat && zero && !seen.has(key)) continue
      const price = a.fiat || zero ? undefined : await c.usdPrice(usdPair(a.code))
      if (!a.fiat && !zero && !price) unpriced++
      const rawRef = await deps.raw.put(conn.id, 'kraken.balance', key, v)
      events.push(mapAccount(a, conn.id, rawRef), mapBalance(a, qty, conn.id, rawRef, at, price))
      seen.add(key)
    }
    if (unpriced) warnings.push(`Kraken had no dollar price for ${unpriced} crypto balance${unpriced === 1 ? '' : 's'}, so ${unpriced === 1 ? 'it is' : 'they are'} shown without a dollar value.`)
    const lastStart = prev?.started ? Date.parse(prev.started) : NaN
    const since = Number.isFinite(lastStart) ? Math.floor(lastStart / 1000) - OVERLAP_S : null
    const next: KrakenCursor = { stage: 'ledger', next: null, since, started: at, seen: [...seen].sort() }
    return { events, cursor: codec.encode(next), hasMore: true, ...(warnings.length ? { warnings } : {}) }
  }

  async function ledgerPage(conn: ConnectionRef, c: KrakenClient, s: KrakenCursor): Promise<SyncResult> {
    const params: Record<string, string> = { with_cursor: 'true' }
    if (s.next) params.cursor = s.next
    if (s.since !== null) params.start = String(s.since)
    const r = await c.read<unknown>('Ledgers', params)
    const ledger = isRecord(r) && isRecord(r.ledger) ? r.ledger : undefined
    if (!ledger) throw new ConnectorError('transient', 'Kraken sent a ledger page Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })
    const events: NormalizedEvent[] = []
    for (const [id, e] of Object.entries(ledger)) {
      if (!isRecord(e) || typeof e.time !== 'number' || typeof e.asset !== 'string' || typeof e.amount !== 'string' || typeof e.fee !== 'string' || typeof e.type !== 'string') {
        throw new ConnectorError('transient', 'Kraken sent a ledger entry Aggregate couldn’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })
      }
      const rawRef = await deps.raw.put(conn.id, 'kraken.ledger', id, e)
      events.push(...mapLedger(id, e as unknown as KrakenLedgerEntry, conn.id, rawRef))
    }
    const cur = isRecord(r) && isRecord(r.cursor) ? str(r.cursor.next) : undefined
    if (cur && cur !== s.next && Object.keys(ledger).length) return { events, cursor: codec.encode({ ...s, next: cur }), hasMore: true }
    return { events, cursor: codec.encode({ stage: 'accounts', next: null, since: null, started: s.started, seen: s.seen }), hasMore: false }
  }

  return {
    describe: () => description,

    async begin() {
      return {
        kind: 'api_key',
        label: 'Kraken API key (read-only)',
        helpUrl: 'https://support.kraken.com/hc/en-us/articles/360000919966-How-to-create-an-API-key',
        placeholder: '',
        steps: [
          'Sign in to Kraken and open Settings → Security → API → Create API key. Name it “Aggregate”.',
          'Tick only Query Funds, Query Open Orders & Trades, Query Closed Orders & Trades and Query Ledger Entries. Leave every other permission off.',
          'Create the key, then copy the API key and the private key Kraken shows once, and paste both here.',
        ],
        permissions: [`${KRAKEN_READ_ONLY} It reads balances and the ledger; it can't trade or move money.`],
        fields: [
          { name: 'apiKey', label: 'API key', secret: true },
          { name: 'apiSecret', label: 'Private key', secret: true },
        ],
      }
    },

    async connect(input) {
      const apiKey = str(input.apiKey)?.trim()
      const apiSecret = str(input.apiSecret)?.trim()
      if (!apiKey || !apiSecret || /\s/.test(apiKey) || !/^[A-Za-z0-9+/=]{40,}$/.test(apiSecret)) {
        throw new ConnectorError('invalid_input', 'Paste the Kraken API key and its private key.', { provider: PROVIDER, forUser: true })
      }
      const secret: KrakenSecret = { apiKey, apiSecret }
      await prove(client(secret), 'connect')
      return { secret, config: { displayName: 'Kraken' } }
    },

    async sync(conn, cursor) {
      const sec = requireSecret(PROVIDER, conn.secret, isSecret)
      const c = client(sec)
      const s = codec.decode(cursor)
      return !s || s.stage === 'accounts' ? accountsPage(conn, c, s) : ledgerPage(conn, c, s)
    },

    async health(conn): Promise<ConnectorHealth> {
      try {
        await client(requireSecret(PROVIDER, conn.secret, isSecret)).read('Balance')
        return { status: 'ok' }
      } catch (e) {
        return healthFromError(e)
      }
    },

    // Kraken has no call that ends a key: the person deletes it.
    async disconnect() {
      return { notRevoked: KRAKEN_NOT_REVOKED }
    },
  }
}
