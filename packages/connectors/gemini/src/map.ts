// Gemini balances, transfers and trades → normalized events. Pure functions; no I/O.
//
// Same model as Coinbase (packages/connectors/coinbase/src/map.ts):
// - A fiat balance (USD, EUR...) is money: an account in its own currency, with rows for what moves it.
// - A crypto balance isn't money in any currency the ledger knows: its account is 'XXX' (kept and shown, never
//   posted), and its snapshot carries the exact quantity as a holding, valued in dollars at Gemini's own notional
//   value. Crypto-side rows aren't sent.
// - A trade against a fiat currency moves money into or out of crypto the owner still holds: CRYPTO_TRADE, which posts
//   to Other assets rather than spending or income.
//
// Gemini has no single ledger of a fiat balance's movements, so a fiat account's rows are its fiat transfers
// (/v2/transfers) and its trades on pairs quoted in it (/v1/mytrades). The balance snapshot is Gemini's own number and
// always wins; anything Gemini moves that neither list shows (an exceptional transfer the docs say /v2/transfers leaves
// out) shows as a difference, never patched over.

import type { AccountUpsert, BalanceSnapshot, TxnUpsert } from '@agfn/contracts'
import { ConnectorError, isoDate, money, toMinor } from '@agfn/connector-sdk'
import { PROVIDER } from './client.ts'

export const NOT_MONEY = 'XXX'
/** Gemini's fiat currencies (gemini.com/fees, symbols list: usd, eur, gbp, sgd pairs; CAD, AUD and HKD balances). */
export const FIAT = new Set(['USD', 'EUR', 'GBP', 'SGD', 'CAD', 'AUD', 'HKD'])

export interface GeminiBalance {
  currency: string
  amount: string
  amountNotional?: string
}
export interface GeminiTransfer {
  type: string
  status: string
  timestampms: number
  eid: number
  currency: string
  amount: string
  method?: string
}
export interface GeminiTrade {
  price: string
  amount: string
  timestamp?: number
  timestampms: number
  type: string
  fee_currency?: string
  fee_amount?: string
  tid: number
  break?: string
}

export const isFiat = (currency: string): boolean => FIAT.has(currency.toUpperCase())
export const accountId = (currency: string, sub?: GeminiSub): string => (sub ? `gemini:${sub.account}:${currency.toUpperCase()}` : `gemini:${currency.toUpperCase()}`)

/** A subaccount in a Gemini group, read through a master Auditor key: each is its own set of accounts. */
export interface GeminiSub {
  /** Gemini's nickname for it: the `account` parameter on every call. */
  account: string
  name: string
}
const subTag = (sub?: GeminiSub) => (sub ? `${sub.account}:` : '')
const DEC = /^-?\d+(\.\d+)?$/

/** Exact a × b of two decimal strings, as a decimal string (no float). */
export function decMul(a: string, b: string): string {
  if (!DEC.test(a) || !DEC.test(b)) throw new ConnectorError('permanent', 'Gemini sent an amount Aggregate can’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })
  const parse = (s: string) => {
    const neg = s.startsWith('-')
    const [w = '0', f = ''] = s.replace('-', '').split('.')
    return { n: BigInt(w + f) * (neg ? -1n : 1n), scale: f.length }
  }
  const x = parse(a)
  const y = parse(b)
  const p = x.n * y.n
  const scale = x.scale + y.scale
  const neg = p < 0n
  const digits = (neg ? -p : p).toString().padStart(scale + 1, '0')
  const out = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits
  return neg ? `-${out}` : out
}

export function mapAccount(b: GeminiBalance, connectionId: string, rawRef: string, sub?: GeminiSub): AccountUpsert {
  const code = b.currency.toUpperCase()
  return {
    type: 'account.upsert',
    externalId: accountId(code, sub),
    connectionId,
    rawRef,
    name: sub ? `Gemini ${sub.name} ${code}` : `Gemini ${code}`,
    accountType: 'crypto',
    currency: isFiat(code) ? code : NOT_MONEY,
    institution: 'Gemini',
    businessHint: 'unknown',
  }
}

export function mapBalance(b: GeminiBalance, connectionId: string, rawRef: string, at: string, sub?: GeminiSub): BalanceSnapshot {
  const code = b.currency.toUpperCase()
  const id = accountId(code, sub)
  const base = { type: 'balance.snapshot' as const, externalId: `${id}@${at.slice(0, 10)}`, connectionId, rawRef, accountExternalId: id, at }
  if (isFiat(code)) return { ...base, current: money(b.amount, code) }
  const value = b.amountNotional !== undefined && DEC.test(b.amountNotional) ? toMinor(b.amountNotional, 'USD') : undefined
  return {
    ...base,
    current: { minor: toMinor(b.amount, NOT_MONEY), currency: NOT_MONEY },
    holdings: [
      {
        securityExternalId: `${PROVIDER}:${code}`,
        ticker: code,
        quantity: b.amount,
        value: value === undefined ? { minor: 0, currency: NOT_MONEY } : { minor: value, currency: 'USD' },
      },
    ],
  }
}

const TRANSFER_SIGN: Record<string, 1 | -1> = { Deposit: 1, Withdrawal: -1, Reward: 1, AdminCredit: 1, AdminDebit: -1 }
const TRANSFER_TEXT: Record<string, string> = { Deposit: 'Deposit to Gemini', Withdrawal: 'Withdrawal from Gemini', Reward: 'Gemini reward', AdminCredit: 'Gemini credit', AdminDebit: 'Gemini debit' }

/** A fiat transfer. Undefined for crypto, or a type or status this mapping doesn't know (never guessed into the books). */
export function mapTransfer(t: GeminiTransfer, connectionId: string, rawRef: string, sub?: GeminiSub): TxnUpsert | undefined {
  const code = t.currency.toUpperCase()
  const sign = TRANSFER_SIGN[t.type]
  const status = t.status === 'Complete' || t.status === 'Advanced' ? 'posted' : t.status === 'Pending' ? 'pending' : undefined
  if (!isFiat(code) || !sign || !status || !DEC.test(t.amount)) return undefined
  const amount = money(t.amount, code)
  const at = new Date(t.timestampms).toISOString()
  return {
    type: 'txn.upsert',
    externalId: `${subTag(sub)}t:${t.eid}`,
    connectionId,
    rawRef,
    accountExternalId: accountId(code, sub),
    date: isoDate(at),
    at,
    amount: { minor: sign * Math.abs(amount.minor), currency: code },
    status,
    counterparty: 'Gemini',
    rawText: [TRANSFER_TEXT[t.type], t.method].filter(Boolean).join(' · ').slice(0, 500),
    ...(t.type === 'Reward' ? { categoryHint: 'INCOME_INTEREST_EARNED' } : {}),
  }
}

/**
 * A trade on a pair quoted in fiat (btcusd), on that fiat account: a buy pays price × amount (plus the fee, when it's
 * charged in that fiat), a sell receives it (less the fee). A trade Gemini fully broke never happened: void.
 */
export function mapTrade(t: GeminiTrade, base: string, quote: string, connectionId: string, rawRef: string, sub?: GeminiSub): TxnUpsert | undefined {
  const q = quote.toUpperCase()
  const side = t.type === 'Buy' ? -1 : t.type === 'Sell' ? 1 : 0
  if (!isFiat(q) || !side) return undefined
  const gross = toMinor(decMul(t.price, t.amount), q)
  const fee = t.fee_currency?.toUpperCase() === q && t.fee_amount && DEC.test(t.fee_amount) ? toMinor(t.fee_amount, q) : 0
  const at = new Date(t.timestampms).toISOString()
  return {
    type: 'txn.upsert',
    externalId: `${subTag(sub)}x:${t.tid}`,
    connectionId,
    rawRef,
    accountExternalId: accountId(q, sub),
    date: isoDate(at),
    at,
    amount: { minor: side * gross - fee, currency: q },
    status: t.break === 'full' ? 'void' : 'posted',
    counterparty: 'Gemini',
    rawText: `${side < 0 ? 'Bought' : 'Sold'} ${t.amount} ${base.toUpperCase()} at ${t.price} ${q}`.slice(0, 500),
    categoryHint: 'CRYPTO_TRADE',
  }
}

/** A spot pair quoted in fiat, from Gemini's symbol list: btcusd → [btc, usd]. Perpetuals and crypto-quoted pairs: none. */
export function fiatPair(symbol: string): [string, string] | undefined {
  const s = symbol.toLowerCase()
  // Perpetuals, and pairs quoted in GUSD (btcgusd: Gemini's dollar stablecoin, crypto here, not USD).
  if (s.endsWith('perp') || s.endsWith('gusd')) return undefined
  for (const f of FIAT) {
    const q = f.toLowerCase()
    if (s.length > q.length && s.endsWith(q)) {
      return [s.slice(0, -q.length), q]
    }
  }
  return undefined
}
