# Model failover

Automatic model failover for DeepSeek Harness sessions. When the model a
session is using fails — the server does not serve it, no longer recognises
it, or the connection drops — the plugin records a new model selection for
that session from a configured, ordered fallback chain. The session
continues on the new model, and DSH's built-in `[model changed: …]` notice
shows everyone in the session what happened. No one has to open the model
picker.

## Behaviour

- **Trigger.** Failover fires on the failure codes in `failoverCodes`, on
  an HTTP status in `failoverStatuses`, or when `failure.message` matches
  any `failoverMessagePatterns` (case-insensitive) — the message patterns
  cover gateways that report an unknown model behind HTTP 400 or 200. The
  default code set includes `PI_AI_ERROR`, the catch-all the llm-pi-ai
  adapter raises for provider HTTP failures it cannot classify (including
  404 model-not-found), plus `SERVER`, `TRANSPORT`, `TIMEOUT` and friends:
  with no retry executor mounted these are terminal, so failover is the
  only recovery. `AUTH`, `QUOTA`, `RATE_LIMIT`, `INVALID_REQUEST`,
  `CONTEXT_WINDOW_EXCEEDED`, `ABORTED` and credential/config codes are
  excluded by default; cancelled requests are never touched.
- **Chain.** The chain is an ordered list of alternatives, not a one-way
  ladder: when the current route appears in it, every OTHER entry is a
  candidate, starting with the one after the failed route and wrapping
  around. A route outside the chain tries the whole chain in order. Since
v0.12 an empty configured chain derives itself at runtime from the
machine's model catalog (`modelController.catalog()`, falling back to
`llm.listProviders()`/`listModels()`), lazily and non-blocking. The
  selected route is recorded via the first-class `AgentModel.select()`
  path (a durable `model/selection` session event); `maxFailoversPerSession`
  (`0` = unlimited) bounds cycling when every model fails.
- **Thinking level follows the target model, never the failed one.** An
  `agent/pre-step` observer records the reasoning effort of every route
  that actually runs — host-wide, across sessions — catching manual
  model-picker changes, not just failovers. When failover (or the
  proactive pre-turn switch) selects a route, the effort resolves in
  order: the chain entry's pin (if any) → the host-wide remembered level
  for that route → this session's remembered level → **omit** (the target
  model's own profile default). The failed model's level is deliberately
  NOT inherited: a switch must run the target at its own level. Levels the
  plugin itself chose are excluded from host memory (a contamination
  guard), so only user/picker choices teach the memory. A route last seen
  *without* a level restores to "no explicit level". The memory is derived
  state; after a host restart it refills from the first observed step.
  Example: qwen4 at xhigh (observed anywhere), mistral dies → the session
  returns to qwen4 at xhigh (not mistral's level).
- **One failed turn, then self-heal.** The agent loop pins a step's
  provider/model before the request, and a retry action re-runs that pinned
  selection — so the turn that hits the dead model ends with its error.
  From the next message onward the session runs on the fallback model
  automatically. Seamless mid-step switching is not possible with the
  current loop contract.
- **Retry policy untouched.** The listener is registered ahead of any
  retry executor, so dead-model failures fail fast instead of burning
  backoff retries. Failures outside the trigger set are delegated with
  `next()`: if `dsh-llm-retry` is mounted it still handles them per the
  provider `retryPolicy`.

## Configuration

All fields live in the plugin row's `config` (bundle patch, or the profile
patch layer overriding the `model-failover` id). Edits apply when the
plugin reloads.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `provider` | string | unset | Restrict failover to one provider route |
| `models` | array | `[]` | Ordered alternatives: `{ model, provider?, reasoningEffort? }` — `reasoningEffort` pins a level for that entry; without it the session's current level is inherited |
| `failoverCodes` | string[] | see Behaviour | Failure codes that trigger failover |
| `failoverStatuses` | number[] | `[404]` | HTTP statuses that trigger failover |
| `failoverMessagePatterns` | string[] | model-not-found wording | Regexes matched against `failure.message` |
| `maxFailoversPerSession` | number | `0` | `0` = unlimited; bounds cycling |

## Seamless continue (delegated to dsh-auto-continue)

This plugin only switches the model; it deliberately does **not** send its
own continue prompt. The failed turn ends with its failure code, and the
installed `dsh-auto-continue` plugin (v0.4.7 in the `web` profile) picks
that up from `turn/end`: when the failure code is in its list (built-ins
`RATE_LIMIT`/`QUOTA`/`ACCOUNT_QUOTA`/`EMPTY_RESPONSE` plus its configured
"additional error codes"), it waits 1–2 s and sends `continue`, so the new
model answers the original request without anyone retyping it. It keeps a
per-session counter (default limit 20), resets on any successful turn or
manual message, and can be disarmed from the composer pill or
Settings → Auto-Continue.

**The failed prompt is re-presented.** A user message from a turn that
never received an assistant reply is appended to the session log but
excluded from the next turn's assembled context (verified live
2026-12-19: "hi" failed on a dead model, and the continue turn's model
answered "this is a fresh session"). The plugin's step observer therefore
captures the claimed user content per turn, and on failover re-presents it
via `agent.inject()` — model-facing context that does not wake the driver,
so auto-continue's follow-up stays the only waker and no turns stack.
Injection is one-shot and scoped to the failing turn's number, so stale
captures cannot leak into later turns. With auto-continue disarmed, the
injected context simply waits for your next message and is delivered then.

For the chain to be seamless end to end, this plugin's `failoverCodes`
must be covered by dsh-auto-continue's configured codes. Current
deployment (2026-12-19): its error-codes list carries
`pi_ai_error`, `server`, `transport`, `timeout`, `stream_closed`,
`malformed_response`, `unknown_model`, `model_unsupported`, `http_404`
(matching is case-insensitive substring over the whole error tree), and
the quick switch is armed. Its settings live in
`~/.dsh/dsh-auto-continue.json` and are editable live through its
`/api/dsh-auto-continue/*` endpoints (or its Settings page).

## Proactive dead-model avoidance (why failures go silent)

When a model fails with a dead-model error, the plugin caches that route as
"dead" host-wide for `deadModelTtlMs` (default 10 minutes). From then on,
whenever a message arrives for a session whose current model is that dead
route (`agent/inbox/inserted` — before the turn claims the message and
before the step's model is pinned), the session is moved to the next live
route **before the request is ever sent**. The user sees no failed turn and
no error row; in a fresh session the core adds no "[model changed]" notice
either, so the switch is completely invisible. Mid-session, the switch
still shows the informational "[model changed]" notice — but no error.

Details:

- Only dead-model failures arm the cache (model-not-found wordings,
  `UNKNOWN_MODEL`, `MODEL_UNSUPPORTED`, `HTTP_404`). Transient faults
  (rate limits, 5xx, timeouts) trigger the reactive failover but do not
  mark the model dead.
- Entries expire after the TTL, so a recovered model is retried — at worst
  one failed turn per expiry window, after which the reactive failover
  re-arms the cache.
- `deadModelTtlMs: 0` disables proactive avoidance entirely (reactive
  failover still works).
- A model seen dead **for the first time** still produces one failed turn
  with an error row: nothing can know a model is dead without trying it.
  Everything after that is silent.

### Why the error row itself cannot be hidden or rewritten

The failed turn's error row is rendered by the core from the `turn/end`
event, and the failure object behind it is **deep-frozen** by the stream
accumulator (`AssistantStreamAccumulator.push` snapshots and
`deepFreeze`s every chunk) before any plugin listener runs — mutating its
message is impossible (an earlier attempt at rewriting it silently did
nothing for exactly this reason). The loop also pins a step's model at
request preparation and offers no clean-end action, so a failed turn always
ends with an error event. Truly hiding the row would require a DSH core
change (e.g. a "plugin-handled, suppress error display" turn outcome).

## Limitations

- The failed turn still surfaces one error before the switch (loop pins
  the step's model; see Behaviour).
- `PI_AI_ERROR` is the llm-pi-ai adapter's catch-all: with it in the
  trigger set, unusual adapter errors also cause failover. That is the
  intended trade-off for "keep the session working across model swaps";
  narrow `failoverCodes` if it misfires.
- Hand-written ESM JavaScript with no build step and no runtime
  dependencies; no config schema is exported (a locally linked bundle
  cannot resolve npm dependencies), so invalid config keys or chain
  entries are dropped with a warning instead of rejected at load.