// Shared helpers: the base URL, the bearer key, and plain errors from Aggregate's {error, message, hint} bodies.

const DEFAULT_BASE = 'https://app.aggregate.finance'

// Only https, except a server on this machine (local development). Anything else is refused before a request is made.
const baseUrl = (bundle) => {
  const raw = String(bundle.authData.base_url || DEFAULT_BASE).trim().replace(/\/+$/, '')
  let u
  try {
    u = new URL(raw)
  } catch (e) {
    throw new Error(`The server address "${raw}" isn't a web address. Leave it as ${DEFAULT_BASE}.`)
  }
  const local = u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !local) throw new Error('The server address must start with https://.')
  if (u.username || u.password || u.search || u.hash) throw new Error('The server address must be just the address, like https://app.example.com.')
  return `${u.origin}${u.pathname === '/' ? '' : u.pathname}`
}

/** "Alex Morgan · Northwind Labs, Personal": who the key acts for and what it sees, at most 80 characters. */
const connectionLabel = (me) => {
  const who = me && me.acting_for ? String(me.acting_for) : 'Aggregate'
  const names = ((me && me.companies) || []).map((c) => c && c.name).filter(Boolean)
  const label = names.length ? `${who} · ${names.join(', ')}` : who
  return label.length > 80 ? `${label.slice(0, 79)}…` : label
}

const addKey = (request, z, bundle) => {
  if (bundle.authData && bundle.authData.api_key) request.headers.Authorization = `Bearer ${bundle.authData.api_key}`
  request.headers.Accept = 'application/json'
  return request
}

const plainErrors = (response, z) => {
  if (response.status < 400) return response
  let body = {}
  try {
    body = response.json || JSON.parse(response.content)
  } catch (e) {
    body = {}
  }
  const message = [body.message, body.hint].filter(Boolean).join(' ') || `Aggregate answered HTTP ${response.status}.`
  if (response.status === 401) throw new z.errors.Error(`Aggregate didn't accept this key. Create a new one in Connect your AI. ${message}`, 'AuthenticationError', 401)
  if (response.status === 429) throw new z.errors.ThrottledError(message, Number(response.getHeader('retry-after')) || 60)
  throw new z.errors.Error(message, body.error || 'AggregateError', response.status)
}

/** {amount: "1234.56", currency: "USD"} → "1234.56 USD" (Zapier fields are flat). */
const money = (m) => (m && typeof m === 'object' && 'amount' in m ? `${m.amount} ${m.currency}` : null)

/** Text written by third parties arrives as {untrusted_text: {text}}; Zaps get the plain text. */
const text = (v) => (v && typeof v === 'object' && v.untrusted_text ? v.untrusted_text.text : v == null ? null : String(v))

const get = async (z, bundle, path, params) => {
  const res = await z.request({ url: `${baseUrl(bundle)}${path}`, params: Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) })
  return res.data !== undefined ? res.data : res.json
}

const companyField = { key: 'company', label: 'Company', helpText: 'A company name, "Personal", or leave empty for every company this key can see.', required: false }

module.exports = { DEFAULT_BASE, baseUrl, connectionLabel, addKey, plainErrors, money, text, get, companyField }
