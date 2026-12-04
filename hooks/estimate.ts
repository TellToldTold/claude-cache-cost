// Pure logic: pricing, the anchor ledger and the cost of the next request.
// No `$` here, so it can be tested directly.

import type { Estimate } from '../types'

export const FIVE_MIN = 5 * 60_000
export const ONE_HOUR = 60 * 60_000

/**
 * The API looks for a cache hit at most ~20 content blocks before a request's
 * breakpoint, and Claude Code puts the breakpoint on the newest message. Rows
 * of the transcript are roughly one block each, so an entry further back than
 * this is not found even while it is alive.
 */
export const LOOKBACK_ROWS = 18

/**
 * One transcript row whose prefix size we know from the API's own counts.
 * `tokens` counts everything sent up to and including the row. `cache` is set
 * when a request ended on this row, so a cache entry ends here.
 */
export type Anchor = {
  tokens: number
  at: number
  cache?: { model: string; ttlMs: number; usedAt: number }
}

export type Anchors = Record<string, Anchor>

/** The system prompt + tools prefix, seen cached on its own. */
export type Base = Record<string, { tokens: number; usedAt: number }>

export type Row = {
  uuid?: string
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly { input: unknown }[]
  toolResults?: readonly { text: string }[]
}

// $/MTok: input, output, cache read. Writes are 1.25x input (5 min) or 2x (1 h).
// Most specific patterns first.
const PRICES: [string, number, number, number][] = [
  ['fable-5-2', 8, 40, 0.2],
  ['mythos-5-2', 8, 40, 0.2],
  ['fable-5-1', 10, 50, 0.25],
  ['mythos-5-1', 10, 50, 0.25],
  ['fable-5', 10, 50, 1.0],
  ['mythos-5', 10, 50, 1.0],
  ['opus-5-5', 4, 20, 0.2],
  ['opus-5', 5, 25, 0.5],
  ['opus-4', 5, 25, 0.5],
  ['sonnet-5-5', 2, 10, 0.1],
  ['sonnet-5', 2, 10, 0.2],
  ['sonnet-4', 3, 15, 0.3],
  ['haiku-5-5', 0.1, 0.5, 0.01],
  ['haiku-4', 1, 5, 0.1],
]

export type Price = { input: number; output: number; read: number; isKnown: boolean }

export function priceOf(model: string, promptTokens = 0): Price {
  const id = model.toLowerCase()
  const hit = PRICES.find(([p]) => id.includes(p))
  if (!hit) return { input: 4, output: 20, read: 0.2, isKnown: false }
  let [, input, output, read] = hit
  // Haiku 5.5 bills prompts over 100K at a higher rate.
  if (hit[0] === 'haiku-5-5' && promptTokens > 100_000) {
    input = 0.5
    output = 2.5
    read = 0.05
  }
  return { input, output, read, isKnown: true }
}

export function sameModel(a: string, b: string): boolean {
  const norm = (m: string) => m.toLowerCase().replace(/\[.*\]$/, '')
  const x = norm(a)
  const y = norm(b)
  return x === y || x.startsWith(y) || y.startsWith(x)
}

export function rowChars(row: Row): number {
  let n = row.text.length
  for (const t of row.toolUses) n += JSON.stringify(t.input ?? {}).length
  for (const r of row.toolResults ?? []) n += r.text.length
  return n
}

export const charsToTokens = (chars: number) => Math.ceil(chars / 4)

export type Located = {
  /** Context size, when an anchor was found among the rows. */
  contextTokens: number | null
  /** Rows after the newest anchor, counted from characters. */
  tailTokens: number
  /**
   * The newest live cache entry within lookback; else the newest lapsed one
   * (so the band can say "expired 3m ago"); null when there is none.
   */
  hit: { tokens: number; expiresAt: number } | null
}

/**
 * Walks the conversation newest-first. The first row with an anchor gives the
 * context size; the first live cache entry within lookback gives the hit.
 * After a rewind the rows past the rewind point are gone from `rows`, so only
 * anchors still in the conversation count: that is the whole trick.
 */
export function locate(
  rowsNewestFirst: readonly Row[],
  anchors: Anchors,
  model: string,
  now: number,
): Located {
  let tailChars = 0
  let contextTokens: number | null = null
  let live: Located['hit'] = null
  let lapsed: Located['hit'] = null

  for (let i = 0; i < rowsNewestFirst.length; i++) {
    const row = rowsNewestFirst[i]!
    const a = row.uuid ? anchors[row.uuid] : undefined

    if (contextTokens === null) {
      if (a) contextTokens = a.tokens
      else tailChars += rowChars(row)
    }

    if (live === null && i < LOOKBACK_ROWS && a?.cache && sameModel(a.cache.model, model)) {
      const expiresAt = a.cache.usedAt + a.cache.ttlMs
      if (expiresAt > now) live = { tokens: a.tokens, expiresAt }
      else lapsed ??= { tokens: a.tokens, expiresAt }
    }

    if (contextTokens !== null && (live !== null || i >= LOOKBACK_ROWS)) break
  }

  const tailTokens = charsToTokens(tailChars)
  return {
    contextTokens: contextTokens === null ? null : contextTokens + tailTokens,
    tailTokens,
    hit: live ?? lapsed,
  }
}

export type Cost = {
  readTokens: number
  writeTokens: number
  readUsd: number
  writeUsd: number
  usd: number
  isWarm: boolean
  /** ms until the hit lapses; negative once it has. */
  leftMs: number | null
  isKnownPrice: boolean
}

/** What the first request of the next prompt costs on the input side. */
export function costOf(est: Estimate, now: number, draftChars: number): Cost {
  const draft = charsToTokens(draftChars)
  const isWarm = est.hitExpiresAt !== null && est.hitExpiresAt > now
  const baseLive = est.baseExpiresAt !== null && est.baseExpiresAt > now
  const cached = isWarm ? est.hitTokens : baseLive ? est.baseTokens : 0
  const readTokens = Math.min(cached, est.contextTokens)
  const writeTokens = est.contextTokens - readTokens + draft
  const price = priceOf(est.model, est.contextTokens + draft)
  const writeMult = est.ttlMs >= ONE_HOUR ? 2 : 1.25
  const readUsd = (readTokens * price.read) / 1e6
  const writeUsd = (writeTokens * price.input * writeMult) / 1e6
  return {
    readTokens,
    writeTokens,
    readUsd,
    writeUsd,
    usd: readUsd + writeUsd,
    isWarm,
    leftMs: est.hitExpiresAt === null ? null : est.hitExpiresAt - now,
    isKnownPrice: price.isKnown,
  }
}

/**
 * Drops anchors set before `t` on these rows. A compaction keeps its newest
 * rows under the same ids, but they now follow a short summary, so the prefix
 * sizes recorded on them before it are far too large.
 */
export function forgetBefore(anchors: Anchors, rows: readonly Row[], t: number): Anchors {
  for (const r of rows) if (r.uuid && (anchors[r.uuid]?.at ?? t) < t) delete anchors[r.uuid]
  return anchors
}

/** Drops anchors older than two weeks, then the oldest past a cap (store is 4 MiB). */
export function prune(anchors: Anchors, now: number, cap = 12_000): Anchors {
  const fresh = Object.entries(anchors).filter(([, a]) => now - a.at < 14 * 24 * ONE_HOUR)
  fresh.sort((x, y) => y[1].at - x[1].at)
  return Object.fromEntries(fresh.slice(0, cap))
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

export function fmtUsd(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(s / 60)
  if (m >= 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

/** One prompt's prediction, as the band showed it at submit, beside what the API reported. */
export type Sample = {
  at: number
  model: string
  note: string
  predicted: { read: number; write: number; usd: number }
  actual: { read: number; write: number; usd: number }
}

export type Usage = {
  input_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_1h_input_tokens?: number
  model: string
}

/** The input side of a request the API answered, priced like costOf. */
export function actualCost(u: Usage): Sample['actual'] {
  const read = u.cache_read_input_tokens
  const p = priceOf(u.model, u.input_tokens + read + u.cache_creation_input_tokens)
  const h1 = u.ephemeral_1h_input_tokens ?? 0
  const m5 = u.cache_creation_input_tokens - h1 // the rest priced as 5 min, as /cost does
  const usd = (read * p.read + (u.input_tokens + m5 * 1.25 + h1 * 2) * p.input) / 1e6
  return { read, write: u.input_tokens + u.cache_creation_input_tokens, usd }
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : 0
}
const pct = (x: number) => `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`
const isReadRight = (s: Sample) =>
  Math.abs(s.predicted.read - s.actual.read) <= Math.max(1000, 0.05 * s.actual.read)

function line(log: readonly Sample[]): string {
  const right = log.filter(isReadRight).length
  const pred = log.reduce((n, s) => n + s.predicted.usd, 0)
  const act = log.reduce((n, s) => n + s.actual.usd, 0)
  const off = median(log.map(s => Math.abs(s.predicted.usd - s.actual.usd) / (s.actual.usd || 1)))
  return (
    `${log.length} prompts · cache read right ${right}/${log.length} · ` +
    `predicted ${fmtUsd(pred)} vs actual ${fmtUsd(act)} (${pct(act ? pred / act - 1 : 0)}) · ` +
    `median miss ${Math.round(off * 100)}%`
  )
}

/** What `/cache-cost stats` prints: overall, then by note. */
export function summarize(log: readonly Sample[]): string {
  if (!log.length) return 'No prompts recorded yet: each prompt you send from now on is logged.'
  const lines = [`All: ${line(log)}`]
  const byNote = new Map<string, Sample[]>()
  for (const s of log) byNote.set(s.note || 'plain', [...(byNote.get(s.note || 'plain') ?? []), s])
  if (byNote.size > 1) for (const [note, xs] of byNote) lines.push(`${note}: ${line(xs)}`)
  const misses = log.filter(s => !isReadRight(s)).slice(-3)
  for (const s of misses) {
    lines.push(
      `miss ${new Date(s.at).toISOString().slice(0, 16).replace('T', ' ')}${s.note ? ` (${s.note})` : ''}: ` +
        `read predicted ${fmtTokens(s.predicted.read)}, actual ${fmtTokens(s.actual.read)}`,
    )
  }
  lines.push('"Cache read right" means within 5% (or 1k tokens) of what the API served.')
  return lines.join('\n')
}
