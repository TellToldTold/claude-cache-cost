/**
 * What the band draws from: the context the next request re-sends and how
 * much of it the prompt cache should serve, with the times those entries lapse.
 */
export type Estimate = {
  /** Model the next request goes to (cache entries are per model). */
  model: string
  /** Tokens the next request re-sends before the new prompt is added. */
  contextTokens: number
  /** Tokens a live conversation cache entry serves while it lasts. */
  hitTokens: number
  /** When that entry lapses (ms since epoch); null when none is live. */
  hitExpiresAt: number | null
  /** Tokens still served once the hit lapses (system prompt + tools). */
  baseTokens: number
  /** When the base entry lapses; null when unknown. */
  baseExpiresAt: number | null
  /** Lifetime new cache writes get, in ms (5 min or 1 h). */
  ttlMs: number
  /** Part of the context was estimated from characters, not API counts. */
  isApprox: boolean
  /** Short note on how the estimate was found ("rewound", "resumed", ...). */
  note: string
}

declare module 'claude-code' {
  interface PluginState {
    'cache-cost': {
      estimate: Shaped<Estimate | null>
      now: number
      draftChars: number
      isHidden: boolean
    }
  }
}
