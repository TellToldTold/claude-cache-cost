# cache-cost

A Claude Code mod that shows, above the prompt, what your **next prompt** will cost before you send it, based on the prompt cache's state:

```
Next prompt ≈ $0.071 · 152k ctx · 148k read $0.030 · 4.6k write $0.037 · warm 42:10
Next prompt ≈ $1.216 · 152k ctx · 0 read $0.000 · 152k write $1.216 · cold, expired 3:05 ago
```

## What it estimates

The input side of the **first API request** your next prompt makes:

- **Context size**: what the request re-sends. It comes from the API's own token counts for earlier requests.
- **Cache read**: the part of that context still in the prompt cache. Reads cost a fraction of the input price.
- **Cache write**: everything else, plus the prompt you are typing (counted live as ~4 characters per token). Writes cost 1.25× input with a 5-minute cache lifetime, or 2× with a 1-hour one. The mod learns which lifetime you get from the API's responses.
- **Warm / cold**: a countdown until the cache entry expires. Each request that reads the entry restarts its timer.

Output tokens and later tool-call requests in the same turn are not included, because they can't be known in advance.

## How it handles rewind, resume and fork

After every request the mod records, per transcript row, how many tokens the request covered and when its cache entry was written or last read. It stores these records across sessions. To estimate, it walks the *current* conversation from newest to oldest:

- **Rewind**: rows after the rewind point are gone, so only cache entries that still sit on the conversation count. The usual result: the prefix up to the rewind point is read, and only the old answer plus your new prompt are written. Entries more than ~20 blocks back are ignored, because the API doesn't look that far back for cache hits.
- **Resume / fork**: these are the same rows (and the cache is shared across sessions), so a forked or resumed conversation is warm while its entries are alive. When the rows aren't recorded, the mod uses the context size and time since the last response that Claude Code reports.
- **Model switch**: cache entries are per model, so a switch shows as cold.
- **Compaction / `/clear`**: nothing recorded applies. Context is estimated from `/context`'s local count (shown with `~`).

The mod also checks itself against each real response: an entry it thought was alive but that served nothing is dropped. The system prompt and tools prefix, which other sessions keep warm too, is learned the same way.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install cache-cost --marketplace TellToldTold/claude-cache-cost
```

Answer `y` to add the marketplace, then pick a scope. From a shell:

```
claude plugin install cache-cost --marketplace TellToldTold/claude-cache-cost
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `TellToldTold/claude-cache-cost`, then **Add plugin**.

## Use

The line appears above the prompt between turns. `/cache-cost` hides or shows it.

`/cache-cost stats` shows how close the estimates have been. For each prompt you send, the mod saves what the line predicted next to what the API reported for that prompt's first request. It keeps the last 500. The stats show how often the cache read was right (within 5%), predicted versus actual cost, and the latest misses, both overall and grouped by situation (rewound, resumed, compacted...). The write side tends to run a little low, because Claude Code adds context at send time that the mod can't see.

## Caveats

- Prices are list prices hardcoded in `hooks/estimate.ts` (fast mode and long-context premiums aside). Unknown models are priced as Opus 5.5 and flagged.
- On a subscription, usage within your plan isn't billed per token. There the figure shows relative cost (how much of your allowance a prompt uses), not money.
- It's an estimate, not your bill.

## Development

```
claude plugin validate .
claude plugin test .
```

## License

MIT
