/**
 * Model failover for DeepSeek Harness.
 *
 * When a model request fails with a configured failure, select the next
 * model in the configured chain for that session and let the failed step
 * end. The session's next step runs on the new model, and DSH's built-in
 * model-switch notice makes the change visible to everyone in the session.
 *
 * Design notes (verified against the installed DSH, 0.2.2-rc.5):
 *
 * - The agent loop pins a step's provider/model at pre-step time, and the
 *   `{ kind: 'retry' }` action re-runs that same pinned selection
 *   (dsh-agent-loop: step() retries inside one while-loop over
 *   decision.selection). This plugin therefore never returns retry: the
 *   failed step ends terminally, and the durable `model/selection` event
 *   written by `AgentModel.select()` applies from the next step. The
 *   user-visible cost is one failed turn per dead-model episode; after
 *   that the session self-heals without anyone touching the model picker.
 * - The listener is registered with `prepend: true` so failover fires
 *   before any retry executor sees the failure. Failures outside the
 *   trigger set are delegated with `next()`, leaving other recovery
 *   policies (e.g. dsh-llm-retry) untouched.
 * - Trigger codes must match what the active provider adapter actually
 *   raises. The llm-pi-ai adapter classifies provider HTTP failures by
 *   text into a small code set and does NOT set `failure.status`: a 404
 *   "model not found" surfaces as `PI_AI_ERROR` with the provider text in
 *   `failure.message` (dsh-llm-pi-ai src/stream.ts classifyPiAiError).
 *   Hence the broad defaults below plus `failoverMessagePatterns`.
 * - v0.12 auto-derivation: an empty `models:` no longer means "disabled" —
 *   the chain is derived at runtime from the machine's own model catalog
 *   (`modelController.catalog()` groups on DSH 0.3.0+, falling back to
 *   `llm.listProviders()`/`llm.listModels()` on older hosts; both optional,
 *   looked up defensively via ctx.get / ctx[name]). Derivation is lazy and
 *   never blocks mount: fire-and-forget at apply(), await-on-first-use in
 *   the reactive path, cached-chain-only in the proactive path. Failures
 *   warn once and retry on the next trigger (services may mount late).
 *   Explicit `models:` always wins; disable the plugin entirely with the
 *   cordis-native row `disabled: true`.
 * - Failover state is a derived per-session counter (WeakMap). The durable
 *   record of every switch is the session's own `model/selection` events;
 *   no new session event types are introduced.
 * - **Thinking level is remembered per model**: an `agent/pre-step`
 *   observer records the reasoning effort of every route the session
 *   actually runs on — this catches manual model-picker changes, not just
 *   failovers. On failover the new selection's effort resolves in order:
 *   the chain entry's pin (if any) → this session's remembered level for
 *   that route → the failed model's current level. A route last seen
 *   without a level restores to "no explicit level" rather than inheriting
 *   the previous model's; only a route never seen in this session
 *   inherits. Omitting effort entirely would fall back to the target
 *   model's adapter default (adapter.ts: `options.reasoningEffort ??
 *   profile.reasoning`) and silently reset the level (typically to off).
 *   The memory is derived per-session state (WeakMap); after a host
 *   restart it refills from the first observed step.
 * - **Proactive dead-model avoidance**: the stream accumulator deep-freezes
 *   every chunk — including the failure object — so the failed turn's error
 *   text and its error row are immutable from a plugin (rewriting them was
 *   tried and is impossible: the failure object is deep-frozen before plugin
 *   listeners run). Instead the plugin
 *   never sends a request to a model it recently saw fail with a dead-model
 *   error: such failures are cached host-wide for `deadModelTtlMs`, and on
 *   `agent/inbox/inserted` — before the turn claims the message and before
 *   pre-step pins the step's model — the session is moved to the next live
 *   route. A known-dead model then answers without a failed turn or error
 *   row; in a fresh session the core adds no "[model changed]" notice, so
 *   the switch is invisible. A model seen dead for the first time still
 *   produces one failed turn (nothing can know without trying); after that
 *   it is silent. Entries expire after the TTL so a recovered model is
 *   retried (at worst one failed turn per expiry window).
 * - **Seamless continue is delegated to dsh-auto-continue** (installed in
 *   the profile): this plugin only switches the model. The failed turn
 *   ends with its failure code; when that code is in dsh-auto-continue's
 *   configured list (its built-ins plus the "additional error codes"
 *   settings), it waits 1–2 s and sends a `continue` follow-up so the new
 *   model answers the original request without anyone retyping it. Keep
 *   this plugin's `failoverCodes` ⊆ (dsh-auto-continue built-ins ∪ its
 *   configured codes) for the chain to be seamless end to end.
 * - **The failed prompt is re-presented**: a user message from a turn that
 *   never received an assistant reply is appended to the session log but
 *   excluded from the next turn's assembled context (verified live
 *   2026-12-19: "hi" failed on a dead model, the continue turn's model
 *   answered "this is a fresh session"). The pre-step observer therefore
 *   captures the claimed user content per turn, and on failover the plugin
 *   re-presents it via `agent.inject()` — model-facing context that does
 *   NOT wake the driver, so dsh-auto-continue's follow-up stays the only
 *   waker and no turns stack. Injection is one-shot per turn and scoped to
 *   the failing turn's number, so stale captures cannot leak into later
 *   turns. If auto-continue is disarmed, the injected context simply waits
 *   for the user's next message and is delivered then.
 * - The plugin carries no runtime dependencies. A locally linked bundle
 *   cannot resolve npm dependencies from its workspace directory, and
 *   cordis passes the raw config through when a plugin exports no `Config`
 *   schema (cordis resolveConfig: "validated config, or config unchanged
 *   if the runtime has no schema"). Defaults and shape checks therefore
 *   live in `normalizeConfig` below.
 *
 * @module @local/dsh-model-failover
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'

export const name = 'model-failover'

/**
 * Failure codes that trigger failover by default. Chosen for a deployment
 * whose provider adapter (llm-pi-ai) flattens provider errors into this
 * text-classified set and mounts no retry executor: every model-request
 * failure that cannot be fixed by resending is terminal, so failover is
 * the only recovery. Excluded on purpose:
 * - AUTH, QUOTA, RATE_LIMIT — switching models on the same server/credential
 *   does not fix these; they belong to retry/backoff or human action.
 * - INVALID_REQUEST — a 400 is usually a genuinely malformed request; the
 *   message patterns below still catch model-not-found wording behind a 400.
 * - CONTEXT_WINDOW_EXCEEDED — opt-in; add it when the next chain entry
 *   reliably has a larger context window.
 * - ABORTED and credential/config codes — failover cannot help.
 * @type {string[]}
 */
const DEFAULT_FAILOVER_CODES = Object.freeze([
  'UNKNOWN_MODEL',
  'MODEL_UNSUPPORTED',
  'HTTP_404',
  'PI_AI_ERROR',
  'SERVER',
  'TRANSPORT',
  'TIMEOUT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  // The model cannot run with the requested thinking level (validated
  // locally before the request reaches the server). Failover moves the
  // session to a chain entry that supports the resolution; it is NOT a
  // dead-model signal, so it never arms the proactive cache.
  'UNSUPPORTED_REASONING_EFFORT',
])

/**
 * Default message patterns (case-insensitive) that trigger failover
 * regardless of code — covers gateways that report an unknown model behind
 * HTTP 400/200 with provider wording.
 * @type {string[]}
 */
const DEFAULT_FAILOVER_MESSAGE_PATTERNS = Object.freeze([
  'model[^\\n]{0,80}(not found|does not exist|unknown|unsupported|not served|no longer)',
  'model_not_found',
  'no model named',
])

/** Codes that unambiguously mean "this model is not served" (not a transient fault). */
const DEAD_MODEL_CODES = Object.freeze(['UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'HTTP_404'])

const DEFAULTS = Object.freeze({
  failoverCodes: DEFAULT_FAILOVER_CODES,
  failoverStatuses: [404],
  failoverMessagePatterns: DEFAULT_FAILOVER_MESSAGE_PATTERNS,
  maxFailoversPerSession: 0,
  deadModelTtlMs: 600_000,
  deadCacheFile: null,
})

const KNOWN_KEYS = new Set(['provider', 'models', 'failoverCodes', 'failoverStatuses', 'failoverMessagePatterns', 'maxFailoversPerSession', 'deadModelTtlMs', 'deadCacheFile'])

/**
 * Normalize and shape-check the raw config, replacing the missing schema.
 * Invalid or unknown entries are dropped with a warning; the plugin stays
 * passive rather than failing the row.
 * @param ctx - plugin context, for warnings.
 * @param raw - raw config object from the patch layer.
 * @returns the normalized config.
 */
function normalizeConfig(ctx, raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  for (const key of Object.keys(config)) {
    if (!KNOWN_KEYS.has(key)) ctx.logger.warn(`model-failover: unknown config key "${key}" ignored`)
  }
  const provider = typeof config.provider === 'string' && config.provider !== '' ? config.provider : undefined
  const rawChain = Array.isArray(config.models) ? config.models : []
  const models = []
  for (const [index, entry] of rawChain.entries()) {
    if (!entry || typeof entry !== 'object' || typeof entry.model !== 'string' || entry.model === '') {
      ctx.logger.warn(`model-failover: models[${index}] is not an object with a non-empty "model"; entry ignored`)
      continue
    }
    models.push({
      model: entry.model,
      ...typeof entry.provider === 'string' && entry.provider !== '' ? { provider: entry.provider } : {},
      ...typeof entry.reasoningEffort === 'string' && entry.reasoningEffort !== '' ? { reasoningEffort: entry.reasoningEffort } : {},
    })
  }
  const failoverCodes = Array.isArray(config.failoverCodes)
    ? config.failoverCodes.filter((code) => typeof code === 'string' && code !== '')
    : DEFAULTS.failoverCodes
  const failoverStatuses = Array.isArray(config.failoverStatuses)
    ? config.failoverStatuses.filter((status) => Number.isInteger(status))
    : DEFAULTS.failoverStatuses
  const rawPatterns = Array.isArray(config.failoverMessagePatterns) ? config.failoverMessagePatterns : DEFAULTS.failoverMessagePatterns
  const failoverMessagePatterns = []
  for (const [index, pattern] of rawPatterns.entries()) {
    if (typeof pattern !== 'string' || pattern === '') continue
    try {
      failoverMessagePatterns.push(new RegExp(pattern, 'i'))
    } catch {
      ctx.logger.warn(`model-failover: failoverMessagePatterns[${index}] is not a valid regex; pattern ignored`)
    }
  }
  const maxRaw = config.maxFailoversPerSession
  const maxFailoversPerSession = Number.isInteger(maxRaw) && maxRaw >= 0 ? maxRaw : DEFAULTS.maxFailoversPerSession
  // deadModelTtlMs: how long a dead-model failure keeps a route out of the
  // proactive path. 0 disables proactive avoidance entirely.
  const rawTtl = config.deadModelTtlMs
  if (rawTtl !== undefined && !(Number.isInteger(rawTtl) && rawTtl >= 0)) {
    ctx.logger.warn('model-failover: deadModelTtlMs must be an integer >= 0; using the default')
  }
  const deadModelTtlMs = Number.isInteger(rawTtl) && rawTtl >= 0 ? rawTtl : DEFAULTS.deadModelTtlMs
  // Persistent dead-model cache: a JSON file surviving host restarts and
  // plugin reinstalls, so a model marked dead stays avoided across them
  // (the TTL timestamp travels with the entry — a restart does not reset
  // the clock). null/false/'' disables persistence (memory-only, as before).
  const rawCacheFile = config.deadCacheFile
  let deadCacheFile = null
  if (typeof rawCacheFile === 'string' && rawCacheFile !== '') {
    // Portable home expansion: '~/...' resolves under the current user's
    // home, so the same bundle config works on any machine/user.
    deadCacheFile = rawCacheFile === '~'
      ? os.homedir()
      : rawCacheFile.startsWith('~/')
        ? `${os.homedir()}/${rawCacheFile.slice(2)}`
        : rawCacheFile
  } else if (rawCacheFile !== null && rawCacheFile !== undefined && rawCacheFile !== false) {
    ctx.logger.warn('model-failover: deadCacheFile must be a non-empty string or false; using the default (disabled)')
  }
  return { provider, models, failoverCodes, failoverStatuses, failoverMessagePatterns, maxFailoversPerSession, deadModelTtlMs, deadCacheFile }
}

/**
 * Choose the next route to try after `current` failed.
 *
 * The chain is an ordered list of alternatives, not a one-way ladder: when
 * the failed route appears in the chain, every OTHER entry is a candidate,
 * starting with the one after the failed route (wrapping around). A route
 * outside the chain tries the whole chain in order. Entries matching the
 * failed route are never candidates.
 *
 * @param chain - normalized chain entries.
 * @param current - the failed selection.
 * @param isExcluded - optional predicate; entries it accepts are skipped
 *   (used by proactive avoidance to skip other known-dead routes).
 * @returns the next entry to select, or undefined when there is none.
 */
export function nextRoute(chain, current, isExcluded) {
  const matchesRoute = (entry) => entry.model === current.model
    && (entry.provider === undefined || entry.provider === '' || entry.provider === current.provider)
  const index = chain.findIndex(matchesRoute)
  const candidates = index >= 0
    ? [...chain.slice(index + 1), ...chain.slice(0, index)]
    : [...chain]
  return candidates.find((entry) => !matchesRoute(entry) && (isExcluded === undefined || !isExcluded(entry)))
}

/**
 * Install the failover listener.
 * @param ctx - plugin context that owns the listener.
 * @param rawConfig - raw config object from the patch layer.
 */
export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(ctx, rawConfig)
  /** Derived per-session failover counter; the durable record is the session log. */
  const failovers = new WeakMap()
  /** Per-session memory of the reasoning effort last seen for each route. */
  const effortMemory = new WeakMap()
  /** Per-session snapshot of the selection last observed at pre-step. */
  const lastSeen = new WeakMap()
  /** Per-session capture of the current turn's claimed user content. */
  const pendingPrompt = new WeakMap()
  /** Host-wide cache of dead-model routes: routeKey -> epoch ms when the entry expires. */
  const deadModels = new Map()
  /** Host-wide memory of the last effort observed per route (user/picker choices only — see myChoices). */
  const effortMemoryHost = new Map()
  /** The effort this plugin last chose per route; the observer skips recording these back (contamination guard). */
  const myChoices = new Map()

  /** True when the route is currently cached as dead (unexpired). */
  function isRouteDead(provider, model, now) {
    const expires = deadModels.get(routeKey(provider, model))
    return expires !== undefined && now <= expires
  }

  /** True when the failure unambiguously says "this model is not served" (not a transient fault). */
  function isDeadModelFailure(failure) {
    if (DEAD_MODEL_CODES.includes(failure.code)) return true
    return config.failoverMessagePatterns.some((pattern) => pattern.test(failure.message ?? ''))
  }

  /** Mark a route dead for the proactive-avoidance window (no-op when ttl <= 0). */
  function markDead(provider, model) {
    if (config.deadModelTtlMs <= 0) return
    deadModels.set(routeKey(provider, model), Date.now() + config.deadModelTtlMs)
    persistDeadCache()
  }

  // --- Persistent dead-cache (v0.10) -------------------------------------
  // Load once at apply(): expired entries are dropped, the rest hydrate the
  // in-memory map. A malformed or unreadable file is ignored (warn once);
  // the plugin then behaves exactly as the memory-only version.
  function loadDeadCache() {
    if (config.deadCacheFile === null) return
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(config.deadCacheFile, 'utf8'))
    } catch (error) {
      if (error !== undefined && error.code !== 'ENOENT') {
        ctx.logger.warn(`model-failover: dead-cache file unreadable (${error.message}); continuing without it`)
      }
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      ctx.logger.warn('model-failover: dead-cache file malformed; continuing without it')
      return
    }
    const now = Date.now()
    let loaded = 0
    for (const [key, expiry] of Object.entries(parsed)) {
      if (typeof expiry !== 'number' || !Number.isFinite(expiry) || now > expiry) continue
      deadModels.set(key, expiry)
      loaded += 1
    }
    if (loaded > 0) ctx.logger.info(`model-failover: hydrated ${loaded} dead-model entr${loaded === 1 ? 'y' : 'ies'} from the persistent cache`)
  }

  // Write the whole map (atomic via tmp+rename). Failures warn once and are
  // otherwise ignored — persistence is best-effort, never fatal.
  let persistWarned = false
  function persistDeadCache() {
    if (config.deadCacheFile === null) return
    try {
      const tmp = `${config.deadCacheFile}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(deadModels.entries()), null, 0), 'utf8')
      fs.renameSync(tmp, config.deadCacheFile)
    } catch (error) {
      if (!persistWarned) {
        persistWarned = true
        ctx.logger.warn(`model-failover: dead-cache persistence failed (${error.message}); continuing memory-only`)
      }
    }
  }
  loadDeadCache()

  /** Effort resolution shared by both switch paths: entry pin > host-wide
   * memory of the target route's last observed level > this session's memory
   * > omit (the model's own profile default). The failed model's level is
   * deliberately NOT inherited: a switch must run the target model at its
   * own level, never the departed model's. */
  function resolveEffort(session, entry, entryProvider, current) {
    if (entry.reasoningEffort !== undefined) return entry.reasoningEffort
    const key = routeKey(entryProvider, entry.model)
    if (effortMemoryHost.has(key)) return effortMemoryHost.get(key)
    const memory = effortMemory.get(session)
    if (memory !== undefined && memory.has(key)) return memory.get(key)
    return undefined
  }

  // v0.12: an empty chain is no longer "disabled" — it is auto-derived from
  // the machine's own model catalog (modelController.catalog() on DSH 0.3.0+,
  // falling back to llm.listProviders()/listModels() on older hosts), so a
  // fresh machine works with zero profile edits. Explicit `models:` config
  // keeps winning untouched. Derivation is lazy and never blocks mount:
  // fire-and-forget at apply(), await-on-first-use in the reactive path,
  // cached-chain-only in the proactive path. Failures warn once and the
  // derivation retries on the next trigger (services may mount late).
  let chain = config.models
  let derived = false
  let deriveWarned = false
  const getService = (name) => {
    try {
      if (typeof ctx.get === 'function') {
        const svc = ctx.get(name)
        if (svc !== undefined && svc !== null) return svc
      }
    } catch { /* service lookup must never throw here */ }
    try {
      const svc = ctx[name]
      if (svc !== undefined && svc !== null) return svc
    } catch {}
    return undefined
  }
  async function deriveFromCatalog() {
    const mc = getService('modelController')
    if (mc && typeof mc.catalog === 'function') {
      const catalog = await mc.catalog()
      const entries = []
      for (const group of catalog?.groups ?? []) {
        if (config.provider && group.id !== config.provider) continue
        for (const model of group.models ?? []) {
          if (model && typeof model.id === 'string' && model.id !== '') {
            entries.push({ model: model.id, provider: group.id })
          }
        }
      }
      if (entries.length > 0) return entries
    }
    const llm = getService('llm')
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      const entries = []
      for (const provider of llm.listProviders()) {
        if (config.provider && provider.id !== config.provider) continue
        for (const model of await llm.listModels(provider.id)) {
          if (model && typeof model.id === 'string' && model.id !== '') {
            entries.push({ model: model.id, provider: provider.id })
          }
        }
      }
      if (entries.length > 0) return entries
    }
    return []
  }
  async function tryDerive() {
    if (chain.length > 0 || derived) return chain
    try {
      const entries = await deriveFromCatalog()
      if (entries.length > 0) {
        chain = entries
        derived = true
        ctx.logger.info(`model-failover: models chain is empty; derived ${entries.length} routes from the model catalog: ${entries.map((e) => `${e.provider}/${e.model}`).join(', ')} (set models: in this row's config to override)`)
      } else if (!deriveWarned) {
        deriveWarned = true
        ctx.logger.warn('model-failover: no model catalog available; the plugin stays passive (derivation retries on the next failure)')
      }
    } catch (err) {
      if (!deriveWarned) {
        deriveWarned = true
        ctx.logger.warn(`model-failover: chain derivation failed (${err && err.message ? err.message : err}); the plugin stays passive (derivation retries on the next failure)`)
      }
    }
    return chain
  }
  if (chain.length === 0) void tryDerive().catch(() => {})

  const routeKey = (provider, model) => `${provider}/${model}`

  /** Record the effort (possibly undefined = "seen without a level") for one route. */
  function remember(session, provider, model, reasoningEffort) {
    let memory = effortMemory.get(session)
    if (memory === undefined) { memory = new Map(); effortMemory.set(session, memory) }
    memory.set(routeKey(provider, model), reasoningEffort)
  }

  /** Snapshot + remember both the departing and the arriving route. */
  function noteSelection(session, selection) {
    const seen = lastSeen.get(session)
    if (seen !== undefined) remember(session, seen.provider, seen.model, seen.reasoningEffort)
    remember(session, selection.provider, selection.model, selection.reasoningEffort)
    lastSeen.set(session, {
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
    })
  }

  /**
   * Observe every step's pinned route so manual model-picker changes (and
   * plain effort changes) feed the per-model effort memory. Purely
   * observational: the decision passes through untouched and any internal
   * error is swallowed — observation must never break a step.
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const session = payload.agent?.session
      if (session !== undefined) {
        // Capture the claimed user content of this step so a failover in the
        // same turn can re-present it (the core's context assembly drops a
        // user message whose turn never received an assistant reply).
        // System-sourced messages (runtime context, model-switch notices,
        // other plugins' follow-ups) are not the user's prompt.
        const messages = Array.isArray(payload.messages) ? payload.messages : []
        const blocks = []
        for (const message of messages) {
          const kind = message?.source?.kind
          if (kind === 'runtime-context' || kind === 'model-selection') continue
          if (typeof kind === 'string' && kind.startsWith('plugin:')) continue
          if (Array.isArray(message?.content)) blocks.push(...message.content)
        }
        if (blocks.length > 0) pendingPrompt.set(session, { turn: payload.turn, blocks })
        // Capture the step's pinned route for the per-model effort memory.
        const selection = payload.modelSelection
        if (selection !== undefined) {
          const seen = lastSeen.get(session)
          const changed = seen === undefined
            || seen.provider !== selection.provider
            || seen.model !== selection.model
            || (seen.reasoningEffort ?? null) !== (selection.reasoningEffort ?? null)
          if (changed) {
            noteSelection(session, selection)
            // Host-wide memory, but only for choices this plugin did not make:
            // a pinned route+effort equal to my last choice for that route is
            // (almost certainly) my own failover/proactive selection, and
            // recording it back would launder inherited levels into "user
            // chosen" memory. A user picking the same route+effort my plugin
            // last chose is indistinguishable and harmless (same value).
            if (myChoices.get(routeKey(selection.provider, selection.model)) !== selection.reasoningEffort) {
              effortMemoryHost.set(routeKey(selection.provider, selection.model), selection.reasoningEffort)
            }
          }
        }
      }
    } catch { /* observation must never break the step */ }
    return decision
  })

  ctx.on('agent/request-error', async (payload, next) => {
    // A cancelled request is not a dead model; never interfere.
    if (payload.signal.aborted) return next()

    const failure = payload.failure
    const triggered = config.failoverCodes.includes(failure.code)
      || (failure.status !== undefined && config.failoverStatuses.includes(failure.status))
      || config.failoverMessagePatterns.some((pattern) => pattern.test(failure.message ?? ''))
    if (!triggered) return next()

    const onlyProvider = config.provider
    if (onlyProvider !== undefined && payload.provider !== onlyProvider) {
      ctx.logger.info(`model-failover: session provider "${payload.provider}" is outside the configured filter "${onlyProvider}"; delegating (set provider: "" to cover any provider)`)
      return next()
    }
    if (chain.length === 0) await tryDerive() // await-on-first-use: this path is already the failure path
    if (chain.length === 0) {
      ctx.logger.info('model-failover: no routes available (chain empty, derivation yielded nothing); delegating')
      return next()
    }

    const agent = payload.agent
    const current = agent.model.current()
    if (current === undefined) return next()

    const session = agent.session
    const count = failovers.get(session) ?? 0
    if (config.maxFailoversPerSession > 0 && count >= config.maxFailoversPerSession) {
      ctx.logger.info(`model-failover: session failover budget reached (${count}/${config.maxFailoversPerSession}); delegating ${payload.provider}/${current.model} (${failure.code})`)
      return next()
    }

    // Skip routes already cached as dead (a dead model and an
    // effort-incompatible model must not ping-pong the session back and
    // forth); when every alternative is dead, delegate with the real error.
    const now = Date.now()
    const entry = nextRoute(chain, current, (candidate) => {
      const provider = (candidate.provider === undefined || candidate.provider === '')
        ? (onlyProvider ?? current.provider)
        : candidate.provider
      return isRouteDead(provider, candidate.model, now)
    })
    if (entry === undefined) {
      // Single-entry chain equal to the failed route, or every alternative
      // is known-dead: nothing new to try.
      ctx.logger.info(`model-failover: no alternative route for ${payload.provider}/${current.model}; delegating`)
      return next()
    }

    const entryProvider = (entry.provider === undefined || entry.provider === '')
      ? (onlyProvider ?? current.provider)
      : entry.provider
    // Remember the failed model's actual level before leaving it.
    remember(session, current.provider, current.model, current.reasoningEffort)
    // Effort resolution: entry pin > host-wide memory of the target route's
    // last observed level > this session's memory > omit (the target's own
    // profile default). The failed model's level is never inherited.
    const effort = resolveEffort(session, entry, entryProvider, current)
    agent.model.select({
      provider: entryProvider,
      model: entry.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    })
    myChoices.set(routeKey(entryProvider, entry.model), effort)
    noteSelection(session, { provider: entryProvider, model: entry.model, reasoningEffort: effort })
    failovers.set(session, count + 1)
    ctx.logger.info(`model-failover: ${payload.provider}/${current.model} failed (${failure.code}${failure.status === undefined ? '' : `, HTTP ${failure.status}`}); ${entryProvider}/${entry.model} selected for the next step${effort === undefined ? '' : ` (reasoning effort: ${effort})`} (session failover #${count + 1})`)

    // A dead-model failure also arms proactive avoidance host-wide: the next
    // message anywhere that lands on this route switches before the request,
    // so those sessions never see a failed turn for it.
    if (isDeadModelFailure(failure)) markDead(current.provider, current.model)

    // Re-present the failed turn's user content so the next turn (typically
    // dsh-auto-continue's "continue") actually sees what was asked. The
    // core drops a user message whose turn never received an assistant
    // reply from the next turn's assembled context. inject() queues
    // model-facing context without waking the driver, so this cannot stack
    // turns on top of auto-continue's follow-up.
    const pending = pendingPrompt.get(session)
    if (pending !== undefined && pending.turn === payload.turn) {
      pendingPrompt.delete(session)
      try {
        agent.inject({
          id: randomUUID(),
          role: 'user',
          content: [
            {
              type: 'text',
              text: '[model-failover] The request below failed on the previous model and never received an answer. '
                + 'The session has switched models; answer this request now, as if it had just been sent.',
            },
            ...pending.blocks,
          ],
          source: { kind: 'plugin:model-failover', provider: entryProvider, model: entry.model },
        })
        ctx.logger.info(`model-failover: re-presented the failed turn's request to ${entryProvider}/${entry.model} via inject`)
      } catch (error) {
        ctx.logger.warn(`model-failover: could not re-present the failed request: ${String(error)}`)
      }
    }

    // Handled without calling next(): the failed step ends terminally, and
    // no retry executor can usefully retry the pinned, dead selection.
    // NOTE: the failure object itself is deep-frozen by the stream
    // accumulator (dsh-llm AssistantStreamAccumulator.push), so rewriting
    // its message for a cleaner display is impossible — the error row the
    // core renders for this turn stays as-is. Proactive avoidance
    // (agent/inbox/inserted below) is what keeps known-dead models from
    // producing this turn at all.
    return undefined
  }, { prepend: true })

  /**
   * Proactive dead-model avoidance: when a message arrives for a session
   * whose current model was recently seen fail with a dead-model error,
   * move the session to the next live route BEFORE the turn starts, so the
   * request never reaches the dead model and the user sees no failed turn
   * and no error row. The inbox insertion fires before the turn claims the
   * message and before pre-step pins the step's model, so a selection made
   * here is the one the turn uses. In a fresh session (no request header
   * yet) the core adds no "[model changed]" notice, making the switch
   * invisible; mid-session it still shows the notice but no error.
   * Fail-safe: any internal error is swallowed — this must never block a
   * message from being delivered.
   */
  ctx.on('agent/inbox/inserted', (payload) => {
    try {
      if (config.deadModelTtlMs <= 0) return
      const agent = payload.agent
      if (agent === undefined || agent.model === undefined) return
      const current = agent.model.current()
      if (current === undefined) return
      const now = Date.now()
      const currentKey = routeKey(current.provider, current.model)
      const expiresAt = deadModels.get(currentKey)
      if (expiresAt === undefined) return
      if (now > expiresAt) {
        // Expired: give the model another chance. Reactive failover still
        // catches it if it is still dead, and re-arms the cache.
        deadModels.delete(currentKey)
        persistDeadCache()
        return
      }
      if (chain.length === 0) return
      const onlyProvider = config.provider
      const providerOf = (entry) => (entry.provider === undefined || entry.provider === '')
        ? (onlyProvider ?? current.provider)
        : entry.provider
      const isDead = (entry) => isRouteDead(providerOf(entry), entry.model, now)
      const entry = nextRoute(chain, current, isDead)
      if (entry === undefined) return
      const entryProvider = providerOf(entry)
      const session = agent.session
      const effort = resolveEffort(session, entry, entryProvider, current)
      agent.model.select({
        provider: entryProvider,
        model: entry.model,
        ...effort === undefined ? {} : { reasoningEffort: effort },
      })
      myChoices.set(routeKey(entryProvider, entry.model), effort)
      if (session !== undefined) {
        noteSelection(session, { provider: entryProvider, model: entry.model, reasoningEffort: effort })
      }
      ctx.logger.info(`model-failover: ${current.provider}/${current.model} is known-dead; proactively selected ${entryProvider}/${entry.model} before the turn started${effort === undefined ? '' : ` (reasoning effort: ${effort})`}`)
    } catch { /* proactive avoidance must never block message delivery */ }
  })
}