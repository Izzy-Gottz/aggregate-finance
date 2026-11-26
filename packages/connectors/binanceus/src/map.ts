// Binance.US balances and USD-pair trades → normalized events. Pure functions; no I/O.
//
// Same model as Gemini and Coinbase:
// - The USD balance is money: an account in USD, with rows for its trades.
// - A crypto balance isn't money in any currency the ledger knows: its account is 'XXX' (kept and shown, never
//   posted), and its snapshot carries the exact quantity as a holding, valued in dollars at Binance.US's last price on
//   its <ASSET>USD pair when there is one. USDT and USDC are crypto here, not dollars.
// - A trade on a USD pair moves money into or out of crypto the owner still holds: CRYPTO_TRADE.
//
// Deposits and withdrawals aren't read (their documented responses carry no date). The USD balance snapshot is
// Binance.US's own number and always wins, so cash moved in or out shows as a difference, never patched over.

import type { AccountUpsert, BalanceSnapshot, TxnUpsert } from '@agfn/contracts'
import { ConnectorError, isoDate, money, toMinor } from '@agfn/connector-sdk'
import { PROVIDER } from './client.ts'

export const NOT_MONEY = 'XXX'
export const FIAT = 'USD'

export interface BinanceUsBalance {
  asset: string
  free: string
  locked: string
}
export interface BinanceUsTrade {
  symbol: string
  id: number
  price: string
  qty: string
  quoteQty: string
  commission: string
  commissionAsset: string
  time: number
  isBuyer: boolean
}

export const accountId = (asset: string): string => `binanceus:${asset.toUpperCase()}`
const DEC = /^-?\d+(\.\d+)?$/
const bad = () => new ConnectorError('permanent', 'Binance.US sent an amount Aggregate can’t read, so this sync stopped. No totals were changed.', { provider: PROVIDER })

function parse(s: string): { n: bigint; scale: number } {
  if (!DEC.test(s)) throw bad()
  const neg = s.startsWith('-')
  const [w = '0', f = ''] = s.replace('-', '').split('.')
  return { n: BigInt(w + f) * (neg ? -1n : 1n), scale: f.length }
}
function fmt(n: bigint, scale: number): string {
  const neg = n < 0n
  const digits = (neg ? -n : n).toString().padStart(scale + 1, '0')
  const out = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits
  return neg ? `-${out}` : out
}
/** Exact a + b of two decimal strings (no float). */
export function decAdd(a: string, b: string): string {
  const x = parse(a)
  const y = parse(b)
  const scale = Math.max(x.scale, y.scale)
  return fmt(x.n * 10n ** BigInt(scale - x.scale) + y.n * 10n ** BigInt(scale - y.scale), scale)
}
/** Exact a × b of two decimal strings (no float). */
export function decMul(a: string, b: string): string {
  const x = parse(a)
  const y = parse(b)
  return fmt(x.n * y.n, x.scale + y.scale)
}

export const total = (b: BinanceUsBalance): string => decAdd(b.free, b.locked)
export const isZero = (amount: string): boolean => !/[1-9]/.test(amount)

export function mapAccount(asset: string, connectionId: string, rawRef: string): AccountUpsert {
  const code = asset.toUpperCase()
  return {
    type: 'account.upsert',
    externalId: accountId(code),
    connectionId,
    rawRef,
    name: `Binance.US ${code}`,
    accountType: 'crypto',
    currency: code === FIAT ? FIAT : NOT_MONEY,
    institution: 'Binance.US',
    businessHint: 'unknown',
  }
}

/** A balance on a day. `usdPrice` is the last price on <ASSET>USD, when Binance.US lists that pair. */
export function mapBalance(asset: string, amount: string, usdPrice: string | undefined, connectionId: string, rawRef: string, at: string): BalanceSnapshot {
  const code = asset.toUpperCase()
  const id = accountId(code)
  const base = { type: 'balance.snapshot' as const, externalId: `${id}@${at.slice(0, 10)}`, connectionId, rawRef, accountExternalId: id, at }
  if (code === FIAT) return { ...base, current: money(amount, FIAT) }
  const value = usdPrice !== undefined && DEC.test(usdPrice) ? toMinor(decMul(amount, usdPrice), 'USD') : undefined
  return {
    ...base,
    current: { minor: toMinor(amount, NOT_MONEY), currency: NOT_MONEY },
    holdings: [
      {
        securityExternalId: `${PROVIDER}:${code}`,
        ticker: code,
        quantity: amount,
        value: value === undefined ? { minor: 0, currency: NOT_MONEY } : { minor: value, currency: 'USD' },
      },
    ],
  }
}

/** A spot pair quoted in dollars: BTCUSD → BTC. USDT, USDC and other dollar coins are crypto: none. */
export function usdBase(symbol: string): string | undefined {
  const s = symbol.toUpperCase()
  if (!s.endsWith(FIAT) || s.length <= FIAT.length) return undefined
  return s.slice(0, -FIAT.length)
}

/** A trade on a USD pair, on the USD account: a buy pays quoteQty (plus a USD fee), a sell receives it (less the fee). */
export function mapTrade(t: BinanceUsTrade, connectionId: string, rawRef: string): TxnUpsert | undefined {
  const base = usdBase(t.symbol)
  if (!base || !DEC.test(t.quoteQty)) return undefined
  const side = t.isBuyer ? -1 : 1
  const gross = toMinor(t.quoteQty, FIAT)
  const fee = t.commissionAsset?.toUpperCase() === FIAT && DEC.test(t.commission) ? toMinor(t.commission, FIAT) : 0
  const at = new Date(t.time).toISOString()
  return {
    type: 'txn.upsert',
    externalId: `x:${t.symbol.toUpperCase()}:${t.id}`,
    connectionId,
    rawRef,
    accountExternalId: accountId(FIAT),
    date: isoDate(at),
    at,
    amount: { minor: side * gross - fee, currency: FIAT },
    status: 'posted',
    counterparty: 'Binance.US',
    rawText: `${side < 0 ? 'Bought' : 'Sold'} ${t.qty} ${base} at ${t.price} USD`.slice(0, 500),
    categoryHint: 'CRYPTO_TRADE',
  }
}
