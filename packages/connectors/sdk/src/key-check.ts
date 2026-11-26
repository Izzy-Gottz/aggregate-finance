// One log line per exchange/billing key check (connect or sync), so false refusals show up in the server logs.
// Only the provider, where it ran, the verdict and each call's HTTP status and provider code. Never a key, secret,
// site name or response body.

export interface KeyCheckStep {
  call: string
  status?: number | null
  code?: string
}
export interface KeyCheckLine {
  provider: string
  at: 'connect' | 'sync'
  access: string
  steps: KeyCheckStep[]
}

export type KeyCheckLog = (line: KeyCheckLine) => void

export const consoleKeyCheckLog: KeyCheckLog = (line) => {
  console.info('[agfn] key check', JSON.stringify(line))
}
