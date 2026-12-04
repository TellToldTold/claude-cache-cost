import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Estimate } from '../types'
import {
  type Anchors,
  type Base,
  FIVE_MIN,
  LOOKBACK_ROWS,
  ONE_HOUR,
  type Row,
  type Sample,
  actualCost,
  costOf,
  fmtDuration,
  forgetBefore,
  fmtTokens,
  fmtUsd,
  locate,
  prune,
  sameModel,
  summarize,
} from './estimate'

// Bump the shape tag when Estimate's fields change.
const estimate = atom({ plugin: 'cache-cost', key: 'estimate' } as const, null, {
  shape: 'estimate-1',
})
const nowAtom = atom({ plugin: 'cache-cost', key: 'now' } as const, 0)
const draftChars = atom({ plugin: 'cache-cost', key: 'draftChars' } as const, 0)
const isHidden = atom({ plugin: 'cache-cost', key: 'isHidden' } as const, false)

type $ = EngineInterface

async function rowsOf($: $, last: number): Promise<Row[]> {
  const got = await $.session.messages({ last })
  return Array.isArray(got) ? (got as Row[]) : []
}

async function loadAnchors($: $): Promise<Anchors> {
  return ((await $.store.get('anchors')) ?? {}) as Anchors
}

async function loadBase($: $): Promise<Base> {
  return ((await $.store.get('base')) ?? {}) as Base
}

async function loadTtl($: $): Promise<number> {
  return Number((await $.store.get('ttlMs')) ?? FIVE_MIN)
}

async function loadLog($: $): Promise<Sample[]> {
  return ((await $.store.get('log')) ?? []) as Sample[]
}

const LOG_CAP = 500

async function logSample($: $, pending: Omit<Sample, 'actual'>, u: TurnUsage) {
  const log = await loadLog($)
  log.push({ ...pending, actual: actualCost(u) })
  await $.store.set('log', log.slice(-LOG_CAP))
}

// Module memory: reset on reload; everything durable is in $.store / $.state.
const mem = {
  isTurnRunning: false,
  isRefreshing: false,
  newestSeen: undefined as string | undefined,
  lastTurnEnd: undefined as string | undefined,
  lastStep: null as { prompt: number; output: number } | null,
  note: '',
  /** Set by a main-conversation compaction until refresh purges its stale anchors. */
  compactedAt: undefined as number | undefined,
  /** The prediction for the prompt just submitted, until its first response. */
  pending: null as Omit<Sample, 'actual'> | null,
}

async function refresh($: $) {
  if (mem.isRefreshing) return
  mem.isRefreshing = true
  try {
    const now = await $.clock.now()
    const model = await $.session.model()
    const anchors = await loadAnchors($)
    const base = await loadBase($)
    const ttlMs = await loadTtl($)

    if (mem.compactedAt !== undefined) {
      forgetBefore(anchors, await rowsOf($, 4096), mem.compactedAt)
      await $.store.set('anchors', anchors)
      mem.compactedAt = undefined
    }

    let rows = await rowsOf($, 64)
    let loc = locate([...rows].reverse(), anchors, model, now)
    if (loc.contextTokens === null && rows.length >= 64) {
      rows = await rowsOf($, 4096)
      loc = locate([...rows].reverse(), anchors, model, now)
    }

    let contextTokens = loc.contextTokens
    let isApprox = loc.tailTokens > 0
    if (contextTokens === null) {
      // Fresh session or just compacted: nothing the API counted is left.
      const usage = await $.session.usage({ breakdown: 'summary' })
      contextTokens = usage.context.breakdown?.totalTokens ?? usage.context.tokens ?? 0
      isApprox = true
    }

    const newest = rows.at(-1)?.uuid
    if (mem.lastTurnEnd && newest !== mem.lastTurnEnd && !rows.some(r => r.uuid === mem.lastTurnEnd)) {
      mem.note ||= 'rewound'
    }
    mem.newestSeen = newest

    const b = Object.entries(base).find(([m]) => sameModel(m, model))?.[1]
    const est: Estimate = {
      model,
      contextTokens,
      hitTokens: loc.hit?.tokens ?? 0,
      hitExpiresAt: loc.hit?.expiresAt ?? null,
      baseTokens: b?.tokens ?? 0,
      baseExpiresAt: b ? b.usedAt + ttlMs : null,
      ttlMs,
      isApprox,
      note: mem.note,
    }
    await update($, estimate, () => est)
    await update($, nowAtom, () => now)
  } finally {
    mem.isRefreshing = false
  }
}

/** Learns from what the API actually did on one main-thread request. */
async function recordStep($: $, rows: Row[], sentAt: number, u: TurnUsage) {
  const newest = rows.at(-1)?.uuid
  if (!newest) return
  const anchors = await loadAnchors($)
  const base = await loadBase($)
  let ttlMs = await loadTtl($)

  if ((u.ephemeral_1h_input_tokens ?? 0) > 0) ttlMs = ONE_HOUR
  else if ((u.ephemeral_5m_input_tokens ?? 0) > 0) ttlMs = FIVE_MIN

  const read = u.cache_read_input_tokens
  const prompt = u.input_tokens + read + u.cache_creation_input_tokens
  const recent = [...rows].reverse().slice(0, LOOKBACK_ROWS)

  if (read > 0) {
    // Refresh the entry that served the read: a read renews its lifetime.
    let best: string | undefined
    for (const r of recent) {
      const a = r.uuid ? anchors[r.uuid] : undefined
      if (!a?.cache || !sameModel(a.cache.model, u.model)) continue
      if (a.tokens <= read * 1.01 + 100 && (!best || a.tokens > anchors[best]!.tokens)) best = r.uuid
    }
    if (best) anchors[best]!.cache!.usedAt = sentAt
    else base[u.model] = { tokens: read, usedAt: sentAt } // only the system prompt + tools hit
  } else {
    // Nothing was served: whatever we thought alive here was not.
    for (const r of recent) {
      const a = r.uuid ? anchors[r.uuid] : undefined
      if (a?.cache && sameModel(a.cache.model, u.model)) delete a.cache
    }
  }
  for (const [m, b] of Object.entries(base)) if (sameModel(m, u.model)) b.usedAt = sentAt

  const isCached = read + u.cache_creation_input_tokens > 0
  anchors[newest] = {
    tokens: prompt,
    at: sentAt,
    ...(isCached ? { cache: { model: u.model, ttlMs, usedAt: sentAt } } : {}),
  }
  mem.lastStep = { prompt, output: u.output_tokens }

  await $.store.set('anchors', anchors)
  await $.store.set('base', base)
  await $.store.set('ttlMs', ttlMs)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const now = await $.clock.now()
    await $.store.set('anchors', prune(await loadAnchors($), now))
    await $.command.register({
      name: 'cache-cost',
      description: 'Show or hide the next-prompt cost estimate; "stats" shows how close past estimates were',
    })

    $.clock.every(2000, async () => {
      const now = await $.clock.now()
      await update($, nowAtom, () => now)
      if (mem.isTurnRunning) return
      const newest = (await rowsOf($, 1)).at(-1)?.uuid
      if (newest !== mem.newestSeen) await refresh($)
    })

    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'cache-cost' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'stats') return { text: summarize(await loadLog($)) }
    if (arg) return { text: 'Usage: /cache-cost (show or hide) · /cache-cost stats' }
    const hidden = await update($, isHidden, h => !h)
    return { text: hidden ? 'Cache cost estimate hidden.' : 'Cache cost estimate shown.' }
  })

  // Resume and fork: when the transcript's rows have no anchors yet (another
  // machine, a store cleared), seed one from what Claude Code itself reports.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if ((e.source === 'resume' || e.source === 'fork') && e.context_tokens) {
      const newest = (await rowsOf($, 1)).at(-1)?.uuid
      const anchors = await loadAnchors($)
      if (newest && !anchors[newest]) {
        const now = await $.clock.now()
        const ttlMs = await loadTtl($)
        const since = (e.seconds_since_last_response ?? 0) * 1000
        anchors[newest] = {
          tokens: e.context_tokens,
          at: now,
          ...(e.prompt_cache_likely_expired
            ? {}
            : { cache: { model: e.model ?? (await $.session.model()), ttlMs, usedAt: now - since } }),
        }
        await $.store.set('anchors', anchors)
      }
      mem.note = e.source === 'fork' ? 'forked' : 'resumed'
      await refresh($)
    }
    return result
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mem.isTurnRunning = true
      mem.note = ''
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const sentAt = await $.clock.now()
    const rows = await rowsOf($, LOOKBACK_ROWS + 6)
    const pending = mem.pending
    mem.pending = null
    const result = yield* next(e)
    if (result.usage) {
      await recordStep($, rows, sentAt, result.usage)
      if (pending) await logSample($, pending, result.usage)
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    mem.isTurnRunning = false

    // The turn's last row: its prefix is the last request plus its answer.
    const last = (await rowsOf($, 1)).at(-1)
    if (last?.uuid && mem.lastStep) {
      const anchors = await loadAnchors($)
      if (!anchors[last.uuid]) {
        anchors[last.uuid] = { tokens: mem.lastStep.prompt + mem.lastStep.output, at: await $.clock.now() }
        await $.store.set('anchors', anchors)
      }
      mem.lastTurnEnd = last.uuid
    }
    mem.lastStep = null
    await refresh($)
    return result
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !result.skip) {
      mem.compactedAt = await $.clock.now()
      mem.note = 'compacted'
    }
    return result
  }).catch(($, e, next) => next(e))

  on('session.end', ($, e, next) => {
    mem.lastTurnEnd = undefined
    mem.note = ''
    return next(e)
  })

  // Snapshot what the band predicts for a prompt that starts a turn, so its
  // first response can be compared against it (`/cache-cost stats`).
  on('prompt.submit', async ($, e, next) => {
    const est = await read($, estimate)
    if (!e.command && !mem.isTurnRunning && est) {
      const now = await $.clock.now()
      const c = costOf(est, now, e.text.length)
      mem.pending = {
        at: now,
        model: est.model,
        note: est.note,
        predicted: { read: c.readTokens, write: c.writeTokens, usd: c.usd },
      }
    }
    return next(e)
  })

  // Track the draft so the prompt being typed is counted as a write too.
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)
    await update($, draftChars, () => box.text.length)
    return box
  })

  on('prompt.change', async ($, e, next) => {
    await update($, draftChars, () => e.text.length)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || e.props.isWorking) return next(e)
    const est = await read($, estimate)
    if (!est || (await read($, isHidden))) return next(e)

    const now = (await read($, nowAtom)) || (await $.clock.now())
    const c = costOf(est, now, await read($, draftChars))
    const { Box, Text } = $.ui.resolve(e)

    const cacheState =
      c.leftMs === null
        ? 'no cache'
        : c.isWarm
          ? `warm ${fmtDuration(c.leftMs)}`
          : `cold, expired ${fmtDuration(-c.leftMs)} ago`
    const approx = est.isApprox ? '~' : ''

    return (
      <Box>
        <Text>
          <Text dimColor>Next prompt ≈ </Text>
          <Text weight="bold">{fmtUsd(c.usd)}</Text>
          <Text dimColor>
            {` · ${approx}${fmtTokens(est.contextTokens)} ctx · `}
            {`${fmtTokens(c.readTokens)} read ${fmtUsd(c.readUsd)} · `}
            {`${fmtTokens(c.writeTokens)} write ${fmtUsd(c.writeUsd)} · `}
          </Text>
          <Text color={c.isWarm ? 'success' : 'warning'}>{cacheState}</Text>
          <Text dimColor>
            {est.note ? ` · ${est.note}` : ''}
            {c.isKnownPrice ? '' : ' · unknown model, priced as Opus'}
          </Text>
        </Text>
      </Box>
    )
  })
}
