import { expect, test } from 'claude-code/testing'

import type { Estimate } from '../types'
import { type Anchors, type Row, FIVE_MIN, ONE_HOUR, actualCost, costOf, forgetBefore, locate, summarize } from './estimate'

const row = (uuid: string, text = ''): Row => ({ uuid, role: 'user', text, toolUses: [] })
const MODEL = 'claude-opus-5-5'
const T0 = 1_000_000

// A conversation: prompt p1 -> request writes 10k ending at p1, answer a1 (10.5k);
// prompt p2 -> request ends at p2 (12k), answer a2 (13k).
const anchors = (): Anchors => ({
  p1: { tokens: 10_000, at: T0, cache: { model: MODEL, ttlMs: FIVE_MIN, usedAt: T0 } },
  a1: { tokens: 10_500, at: T0 },
  p2: { tokens: 12_000, at: T0 + 60_000, cache: { model: MODEL, ttlMs: FIVE_MIN, usedAt: T0 + 60_000 } },
  a2: { tokens: 13_000, at: T0 + 60_000 },
})
const chain = ['p1', 'a1', 'p2', 'a2'].map(id => row(id)).reverse()

test('a follow-up within the TTL reads the last request and writes the answer', () => {
  const loc = locate(chain, anchors(), MODEL, T0 + 120_000)
  expect(loc.contextTokens).toBe(13_000)
  expect(loc.hit?.tokens).toBe(12_000)
})

test('past the TTL nothing is read', () => {
  const now = T0 + 60_000 + FIVE_MIN + 1
  const loc = locate(chain, anchors(), MODEL, now)
  const est: Estimate = {
    model: MODEL,
    contextTokens: loc.contextTokens!,
    hitTokens: loc.hit!.tokens,
    hitExpiresAt: loc.hit!.expiresAt,
    baseTokens: 0,
    baseExpiresAt: null,
    ttlMs: FIVE_MIN,
    isApprox: false,
    note: '',
  }
  const c = costOf(est, now, 0)
  expect(c.isWarm).toBe(false)
  expect(c.readTokens).toBe(0)
  expect(c.writeTokens).toBe(13_000)
  // 13k * $4/MTok * 1.25
  expect(Math.abs(c.usd - 0.065) < 1e-9).toBe(true)
})

test('after a rewind to before p2, only the p1 entry counts', () => {
  const rewound = ['p1', 'a1'].map(id => row(id)).reverse()
  const loc = locate(rewound, anchors(), MODEL, T0 + 120_000)
  expect(loc.contextTokens).toBe(10_500)
  expect(loc.hit?.tokens).toBe(10_000)
})

test('rows after the newest anchor are counted from characters', () => {
  const longer = [row('x', 'a'.repeat(4000)), ...chain]
  const loc = locate(longer, anchors(), MODEL, T0 + 120_000)
  expect(loc.contextTokens).toBe(14_000)
  expect(loc.tailTokens).toBe(1000)
})

test('another model shares no cache', () => {
  const loc = locate(chain, anchors(), 'claude-sonnet-5-5', T0 + 120_000)
  expect(loc.hit).toBe(null)
})

test('after a compaction, rows it kept lose their pre-compaction sizes', () => {
  // The compaction kept a2 and added a summary row s; new requests anchor later.
  const kept = forgetBefore(anchors(), [row('a2'), row('s')], T0 + 120_000)
  const loc = locate([row('s', 'a'.repeat(8000)), row('a2')], kept, MODEL, T0 + 130_000)
  expect(kept.a2).toBe(undefined)
  expect(kept.p1?.tokens).toBe(10_000) // rows not in the new conversation are left alone
  expect(loc.contextTokens).toBe(null) // falls back to Claude Code's own count
})

test('a 1h write costs 2x input', () => {
  const est: Estimate = {
    model: MODEL,
    contextTokens: 100_000,
    hitTokens: 90_000,
    hitExpiresAt: T0 + ONE_HOUR,
    baseTokens: 0,
    baseExpiresAt: null,
    ttlMs: ONE_HOUR,
    isApprox: false,
    note: '',
  }
  const c = costOf(est, T0, 400) // 100 draft tokens
  expect(c.readTokens).toBe(90_000)
  expect(c.writeTokens).toBe(10_100)
  // read 90k * $0.20 + write 10.1k * $4 * 2
  expect(Math.abs(c.usd - (0.018 + 0.0808)) < 1e-9).toBe(true)
})

test('actual cost prices reads, 1h writes and the rest as 5 min', () => {
  const a = actualCost({
    input_tokens: 10,
    cache_read_input_tokens: 90_000,
    cache_creation_input_tokens: 10_000,
    ephemeral_1h_input_tokens: 10_000,
    model: MODEL,
  })
  expect(a.read).toBe(90_000)
  expect(a.write).toBe(10_010)
  // 90k * $0.20 + 10k * $4 * 2 + 10 * $4
  expect(Math.abs(a.usd - (0.018 + 0.08 + 0.00004)) < 1e-9).toBe(true)
})

test('stats count a read as right within 5%, and list the misses', () => {
  const s = (note: string, pRead: number, aRead: number) => ({
    at: T0,
    model: MODEL,
    note,
    predicted: { read: pRead, write: 1000, usd: 0.1 },
    actual: { read: aRead, write: 1000, usd: 0.1 },
  })
  const out = summarize([s('', 100_000, 98_000), s('rewound', 100_000, 20_000)])
  expect(out.includes('All: 2 prompts · cache read right 1/2')).toBe(true)
  expect(out.includes('rewound: 1 prompts · cache read right 0/1')).toBe(true)
  expect(out.includes('read predicted 100k, actual 20k')).toBe(true)
  expect(summarize([]).startsWith('No prompts recorded yet')).toBe(true)
})
