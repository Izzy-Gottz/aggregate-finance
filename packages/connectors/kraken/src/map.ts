// Kraken balances and ledger entries → normalized events, the Coinbase way (packages/connectors/coinbase/src/map.ts):
//
// - A cash balance (USD, EUR, GBP… Kraken names them ZUSD, ZEUR…) is money: an account in its currency, with every
//   ledger entry on it, so its balance checks against Kraken's to the cent.
// - A crypto balance (XXBT, XETH, USDC, SOL.S…) isn't money in any currency the ledger knows: an 'XXX' account (kept and
//   shown, never posted), whose snapshot carries the exact quantity as a holding, valued in dollars at Kraken's last
//   trade price. Crypto-side ledger entries aren't sent.
// - A cash entry that is one side of a crypto trade (trade, spend, receive, conversion, sale) is money into or out of
//   crypto the owner still holds: CRYPTO_TRADE, which posts to Other assets. Deposits and withdrawals are left unhinted,
//   so they pair with the bank row as transfers. Staking and rewards paid in cash are interest.
// - Kraken keeps an entry's fee apart from its amount (balance moves by amount − fee), so a fee is its own row.

import type { AccountUpsert, BalanceSnapshot, TxnUpsert } from '@agfn/contracts'
import { instantAt, isoDate, money, normalizeCurrency, toMinor } from '@agfn/connector-sdk'
import { PROVIDER } from './client.ts'

export const NOT_MONEY = 'XXX'

/** Fiat Kraken holds (docs list these; Z-prefixed four-letter codes are the older names). */
const FIAT = new Set(['USD', 'EUR', 'GBP', 'CAD', 'JPY', 'CHF', 'AUD', 'AED'])

export interface KrakenAsset {
  /** Kraken's key, exactly as sent (ZUSD, XXBT, USDT.F). */
  key: string
  /** Plain code: USD, BTC, USDT. */
  code: string
  /** The suffix after a dot (F, S, M, B, T, HOLD), if any. */
  suffix?: string
  fiat: boolean
}

export function parseAsset(key: string): KrakenAsset {
  const [head = key, suffix] = key.split('.', 2)
  let code = head.toUpperCase()
  if (/^[XZ][A-Z]{3}$/.test(code) && (FIAT.has(code.slice(1)) || code.startsWith('X'))) code = code.slice(1)
  if (code === 'XBT') code = 'BTC'
  if (code === 'XDG') code = 'DOGE'
  return { key, code, ...(suffix ? { suffix: suffix.toUpperCase() } : {}), fiat: FIAT.has(code) }
}

/** The pair Kraken's Ticker knows for a code's dollar price (BTC → XBTUSD). */
export function usdPair(code: string): string {
  return `${code === 'BTC' ? 'XBT' : code === 'DOGE' ? 'XDG' : code}USD`
}

const SUFFIX_NAME: Record<string, string> = { S: 'staked', M: 'opt-in rewards', F: 'Kraken Rewards', B: 'yield', T: 'tokenized', HOLD: 'on hold' }

export function accountName(a: KrakenAsset): string {
  const s = a.suffix ? ` (${SUFFIX_NAME[a.suffix] ?? a.suffix.toLowerCase()})` : ''
  return `Kraken ${a.code}${s}`.slice(0, 120)
}

export const accountId = (key: string) => `${PROVIDER}:${key}`

export function mapAccount(a: KrakenAsset, connectionId: string, rawRef: string): AccountUpsert {
  return {
    type: 'account.upsert',
    externalId: accountId(a.key),
    connectionId,
    rawRef,
    name: accountName(a),
    accountType: 'crypto',
    currency: a.fiat ? normalizeCurrency(a.code) : NOT_MONEY,
    institution: 'Kraken',
    businessHint: 'unknown',
  }
}

/** Dollars (cents) for a quantity at a USD price. Display only, rounded to cents, never posted. */
export function usdCents(quantity: string, price: string | undefined): number | undefined {
  const q = Number(quantity)
  const p = Number(price)
  if (!price || !Number.isFinite(q) || !Number.isFinite(p) || p <= 0) return undefined
  return Math.round(q * p * 100)
}

export function mapBalance(a: KrakenAsset, quantity: string, connectionId: string, rawRef: string, at: string, price: string | undefined): BalanceSnapshot {
  const base = { type: 'balance.snapshot' as const, externalId: `${accountId(a.key)}@${at.slice(0, 10)}`, connectionId, rawRef, accountExternalId: accountId(a.key), at }
  if (a.fiat) return { ...base, current: money(quantity, normalizeCurrency(a.code)) }
  const value = usdCents(quantity, price)
  return {
    ...base,
    current: { minor: toMinor(quantity, NOT_MONEY), currency: NOT_MONEY },
    holdings: [
      {
        securityExternalId: `${PROVIDER}:${a.code}`,
        ticker: a.code,
        quantity,
        value: value === undefined ? { minor: 0, currency: NOT_MONEY } : { minor: value, currency: 'USD' },
      },
    ],
  }
}

/** One ledger entry, as Kraken sends it (docs.kraken.com/api/docs/rest-api/get-ledgers-info). */
export interface KrakenLedgerEntry {
  refid?: string
  time: number
  type: string
  subtype?: string
  aclass?: string
  asset: string
  amount: string
  fee: string
  balance?: string
}

const TRADE = new Set(['trade', 'spend', 'receive', 'conversion', 'sale', 'nfttrade'])
const INCOME = new Set(['staking', 'reward', 'dividend', 'earn'])

export function ledgerHint(e: KrakenLedgerEntry, inflow: boolean): string | undefined {
  if (TRADE.has(e.type)) return 'CRYPTO_TRADE'
  if (inflow && INCOME.has(e.type)) return 'INCOME_INTEREST_EARNED'
  return undefined
}

const LABEL: Record<string, string> = {
  trade: 'Crypto trade',
  spend: 'Bought crypto',
  receive: 'Sold crypto',
  conversion: 'Converted',
  deposit: 'Deposit to Kraken',
  withdrawal: 'Withdrawal from Kraken',
  transfer: 'Transfer',
  staking: 'Staking',
  reward: 'Rewards',
  dividend: 'Dividend',
  adjustment: 'Adjustment',
}

const isZero = (s: string) => !/[1-9]/.test(s)

/** A cash ledger entry → its row, plus a fee row when Kraken charged one. Crypto entries → nothing. */
export function mapLedger(id: string, e: KrakenLedgerEntry, connectionId: string, rawRef: string): TxnUpsert[] {
  const a = parseAsset(e.asset)
  if (!a.fiat) return []
  const cur = normalizeCurrency(a.code)
  const when = new Date(Math.floor(e.time * 1000)).toISOString()
  const common = { type: 'txn.upsert' as const, connectionId, rawRef, accountExternalId: accountId(a.key), date: isoDate(when), ...(instantAt(when) ? { at: instantAt(when) } : {}), status: 'posted' as const, counterparty: 'Kraken' }
  const out: TxnUpsert[] = []
  if (!isZero(e.amount)) {
    const amount = money(e.amount, cur)
    const hint = ledgerHint(e, amount.minor > 0)
    const text = [LABEL[e.type] ?? e.type.replace(/_/g, ' '), e.subtype].filter(Boolean).join(' · ').slice(0, 500)
    out.push({ ...common, externalId: id, amount, rawText: text, ...(hint ? { categoryHint: hint } : {}) })
  }
  if (!isZero(e.fee)) {
    const fee = money(e.fee, cur)
    out.push({ ...common, externalId: `${id}:fee`, amount: { minor: -Math.abs(fee.minor), currency: cur }, rawText: `Kraken fee · ${LABEL[e.type] ?? e.type}`.slice(0, 500), categoryHint: 'BANK_FEES' })
  }
  return out
}
