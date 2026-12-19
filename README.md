# dsh-model-failover

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) plugin that keeps
your sessions alive when an LLM model stops working: it automatically fails
over to the next model in a configured chain — and once a model is known
bad, it switches *before* the turn starts, so you never see the error at
all.

## What it does

- **Reactive failover** — when a model request fails with a dead-model,
  unsupported-model, effort-validation, or transient-server error, the
  session moves to the next model in the chain (wrapping around) and the
  failed prompt is re-presented so the new model answers it.
- **Proactive avoidance (silent)** — dead-model failures are cached
  host-wide (persisted to a JSON file, TTL-based). When a new message
  arrives for a session whose current model is known-dead, the session is
  switched *before the turn starts*: no failed turn, no error row, and in a
  fresh session not even a "[model changed]" notice.
- **Per-model thinking levels** — each model comes back at the reasoning
  level you last used it at (remembered host-wide from your picker
  choices; the plugin's own choices never pollute the memory). A model
  never observed runs at its own profile default — the failed model's level
  is never carried over.
- **No ping-pong** — failover skips known-dead routes; transient failures
  (rate limits, 5xx) fail over but never mark a model dead.

## Requirements

- DeepSeek Harness 0.2.2-rc family (verified against 0.2.2-rc.5).
- No npm dependencies, no build step — one self-contained `index.js`.

## Install

See [INSTALL.md](INSTALL.md). Short version: clone/copy this folder, adapt
`provider` and `models` in `cordis.patch.yml` to your setup, then in DSH:
**Plugins → Add plugin** → select the folder (or have your DSH agent run
`plugin_manager install_bundle` with the folder path).

For the seamless re-drive of failed turns (the automatic "continue" after
a switch), also install the **dsh-auto-continue** plugin — see INSTALL.md
for the error-codes list to add.

## Configuration

All config lives in the `model-failover` row of `cordis.patch.yml`:

| Key | Default | Meaning |
|---|---|---|
| `provider` | — | restrict failover to this provider id |
| `models` | — | ordered chain; every other entry is a candidate, wrapping |
| `failoverCodes` | see yml | failure codes that trigger failover |
| `failoverStatuses` | `[404]` | HTTP statuses that trigger failover |
| `failoverMessagePatterns` | see yml | case-insensitive patterns, trigger regardless of code |
| `maxFailoversPerSession` | `0` (unlimited) | bound on cycling when everything fails |
| `deadModelTtlMs` | `600000` | how long a dead-model mark lasts (0 disables proactive avoidance) |
| `deadCacheFile` | `~/.dsh/model-failover-dead-models.json` | persistent dead cache (`false` = memory-only) |

## Any model, any provider

The plugin has no hard-coded models or providers. `models:` is the only
machine-specific input: list the models your LLM server serves (copy the
ids from your provider row's `models:` list), in failover order.
`provider: ""` (the shipped default) covers whatever provider the session
uses; set a provider id to restrict the chain to one. An empty `models:`
(the shipped default) auto-derives the chain at runtime from the machine's
own model catalog — every configured provider and model, in catalog order
— so a fresh machine needs **no** profile edits: install, restart, done.
Set an explicit list only to override order or restrict scope; disable
failover entirely with `disabled: true` on the row. Every path that
declines to switch (provider-filter mismatch, no catalog, no live
alternative, budget reached) logs why, so a stuck session always explains
itself in the log.

## Tests

```
node test.mjs
```

54 unit tests covering failover, proactive avoidance, effort memory,
dead-cache persistence, and malformed-input safety.

## Known limits

- The **first** failure of a model on a given host shows one error row —
  nothing knows the model is dead until something tries it. Every failure
  after that is silent for the TTL duration.
- The error row of a failed turn is rendered by DSH core and cannot be
  rewritten or hidden by plugins (verified against 0.2.2-rc.5 source).

## License

MIT — see [LICENSE](LICENSE).
