const m = await import('./index.js')
let pass = 0, fail = 0
function check(name, cond) { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL') + '  ' + name) }

async function setup(config, services = {}) {
  const listeners = {}
  const warns = []
  const infos = []
  const ctx = {
    logger: { info: (msg) => infos.push(String(msg)), warn: (msg) => warns.push(String(msg)) },
    on: (name, fn) => { listeners[name] = fn },
    get: (name) => services[name],
  }
  await m.apply(ctx, config)
  return {
    onFail: listeners['agent/request-error'],
    onPreStep: listeners['agent/pre-step'],
    onInbox: listeners['agent/inbox/inserted'],
    warns,
    infos,
  }
}

function makeAgent(model) {
  const agent = {
    session: {},
    injected: [],
    model: {
      current: () => model,
      select: (s) => { agent.model.current = () => s; agent.selected = s },
    },
    inject: (m) => { agent.injected.push(m) },
  }
  return agent
}

const dead = (msg = '404 model does not exist') => ({ message: msg, code: 'PI_AI_ERROR' })
const payload = (agent, failure, provider = 'custom') => ({
  signal: { aborted: false }, agent, provider, failure, turn: 1, step: 1,
})
// Simulate one step boundary observing `sel` as the pinned route.
async function preStep(h, agent, sel, { messages = [], turn = 1, step = 1 } = {}) {
  const decision = { kind: 'accept', messages: [{ type: 'text', text: 'x' }] }
  const result = await h.onPreStep(
    { agent, messages, turn, step, signal: { aborted: false }, modelSelection: sel },
    async () => decision,
  )
  if (result !== decision) throw new Error('pre-step listener did not pass the decision through')
}
const userMsg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const cfg = { provider: 'custom', models: [{ model: 'qwen4-35b-a3b' }, { model: 'mistral-5-nano' }] }
const Q = 'qwen4-35b-a3b', M = 'mistral-5-nano'

// --- v0.2 regression core (no pre-step observations involved) ---
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'high' })
  const res = await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('last-entry dead model fails over', res === undefined && agent.selected?.model === Q)
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  const res = await h.onFail(payload(agent, { message: '503 service unavailable', code: 'SERVER' }), async () => 'DELEGATED')
  check('rotates back to the other chain entry', res === undefined && agent.selected?.model === M)
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M })
  const res = await h.onFail(payload(agent, { message: '401 invalid key', code: 'AUTH' }), async () => 'DELEGATED')
  check('AUTH delegates', res === 'DELEGATED' && agent.selected === undefined)
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  const res = await h.onFail(payload(agent, { message: '429 rate limit', code: 'RATE_LIMIT' }), async () => 'DELEGATED')
  check('RATE_LIMIT delegates', res === 'DELEGATED' && agent.selected === undefined)
}
{
  const h = await setup({ models: [{ model: Q }] })
  const agent = makeAgent({ provider: 'custom', model: Q })
  const res = await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('single-entry chain delegates', res === 'DELEGATED' && agent.selected === undefined)
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: 'some-manual-pick' })
  const res = await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('unlisted route falls to chain head', res === undefined && agent.selected?.model === Q)
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M })
  const res = await h.onFail(payload(agent, { message: '400 {"code":"model_not_found"}', code: 'INVALID_REQUEST' }), async () => 'DELEGATED')
  check('message pattern catches 400-wrapped model_not_found', res === undefined && agent.selected?.model === Q)
}
{
  const h = await setup({ ...cfg, maxFailoversPerSession: 1 })
  const agent = makeAgent({ provider: 'custom', model: M })
  const r1 = await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  const r2 = await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('budget: first failover happens, second delegates', r1 === undefined && r2 === 'DELEGATED')
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'other', model: M })
  const res = await h.onFail(payload(agent, dead(), 'other'), async () => 'DELEGATED')
  check('provider filter delegates foreign provider', res === 'DELEGATED' && agent.selected === undefined)
}
{
  const chain = cfg.models
  check('nextRoute: head->second', m.nextRoute(chain, { provider: 'custom', model: Q }).model === M)
  check('nextRoute: last->head (wrap)', m.nextRoute(chain, { provider: 'custom', model: M }).model === Q)
  check('nextRoute: unlisted->head', m.nextRoute(chain, { provider: 'custom', model: 'zzz' }).model === Q)
  check('nextRoute: single-entry self->undefined', m.nextRoute([{ model: 'a' }], { provider: 'custom', model: 'a' }) === undefined)
}

// --- v0.9: never-seen target omits effort (the failed model's level is NOT inherited) ---
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'high' })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.9: never-seen target omits effort (no inheritance)', agent.selected?.model === Q && agent.selected?.reasoningEffort === undefined)
}
{
  const h = await setup({ ...cfg, models: [{ model: Q, reasoningEffort: 'low' }, { model: M }] })
  const agent = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'high' })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.4: chain-entry pin wins over inheritance', agent.selected?.reasoningEffort === 'low')
}
{
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.4: no effort anywhere -> key omitted', !('reasoningEffort' in (agent.selected ?? {})))
}

// --- v0.5 per-model effort memory ---
{
  // THE USER'S EXACT SCENARIO: qwen@xhigh seeded, manual switch to mistral@low,
  // mistral fails -> back to qwen must restore xhigh (not inherit low).
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  agent.model.current = () => ({ provider: 'custom', model: M, reasoningEffort: 'low' }) // manual picker change
  await preStep(h, agent, { provider: 'custom', model: M, reasoningEffort: 'low' })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.5: user scenario - qwen restored at its own xhigh, not mistral low',
    agent.selected?.model === Q && agent.selected?.reasoningEffort === 'xhigh')
}
{
  // memory beats inheritance: mistral previously seen at low; qwen now at high fails
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'low' })
  await preStep(h, agent, { provider: 'custom', model: M, reasoningEffort: 'low' })
  agent.model.current = () => ({ provider: 'custom', model: Q, reasoningEffort: 'high' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'high' })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.5: remembered target level beats inheriting failed model level',
    agent.selected?.model === M && agent.selected?.reasoningEffort === 'low')
}
{
  // remembered "no level" stays "no level" (does not inherit the failed model's)
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M })
  await preStep(h, agent, { provider: 'custom', model: M })
  agent.model.current = () => ({ provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.5: remembered no-level route omits effort',
    agent.selected?.model === M && !('reasoningEffort' in (agent.selected ?? {})))
}
{
  // entry pin beats memory
  const h = await setup({ ...cfg, models: [{ model: Q }, { model: M, reasoningEffort: 'low' }] })
  const agent = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'high' })
  await preStep(h, agent, { provider: 'custom', model: M, reasoningEffort: 'high' })
  agent.model.current = () => ({ provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.5: entry pin beats remembered level', agent.selected?.model === M && agent.selected?.reasoningEffort === 'low')
}
{
  // effort-only change on the same model is re-remembered
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'high' })
  agent.model.current = () => ({ provider: 'custom', model: Q, reasoningEffort: 'high' })
  // fail over to M (never seen): effort is omitted (no inheritance)...
  await h.onFail(payload(agent, { message: '502 bad gateway', code: 'SERVER' }), async () => 'DELEGATED')
  check('v0.9: never-seen target M omits effort', agent.selected?.model === M && agent.selected?.reasoningEffort === undefined)
  // ...then back to qwen: host memory holds the latest user-observed level (high)
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.9: qwen returns at host-remembered latest effort (high)', agent.selected?.model === Q && agent.selected?.reasoningEffort === 'high')
}
{
  // pre-step listener must pass the decision through even with odd payloads
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  const decision = { kind: 'reject', messages: [] }
  const result = await h.onPreStep(
    { agent, messages: [], turn: 1, step: 1, signal: { aborted: true }, modelSelection: undefined },
    async () => decision,
  )
  check('v0.5: pre-step observer passes decision through (no selection)', result === decision)
}

// --- v0.6 re-presentation of the failed prompt ---
{
  // THE USER'S EXACT SCENARIO: new session, first prompt "hi" fails on the
  // dead model; failover must inject the prompt so the continue turn sees it.
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agent, { provider: 'custom', model: Q, reasoningEffort: 'xhigh' },
    { messages: [userMsg('hi')], turn: 1, step: 1 })
  await h.onFail({ ...payload(agent, dead()), turn: 1 }, async () => 'DELEGATED')
  check('v0.6: failed prompt re-presented via inject', agent.injected.length === 1)
  const inj = agent.injected[0] ?? {}
  check('  injected content carries framing + original blocks',
    inj.content?.[0]?.text?.includes('[model-failover]') && inj.content?.[1]?.text === 'hi')
  check('  injected source kind is plugin:model-failover', inj.source?.kind === 'plugin:model-failover')
  check('  failover still switched the model', agent.selected?.model === M)
}
{
  // one-shot + turn-scoped: a later failover without a new prompt injects nothing
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  await preStep(h, agent, { provider: 'custom', model: Q }, { messages: [userMsg('hi')], turn: 1 })
  await h.onFail({ ...payload(agent, dead()), turn: 1 }, async () => 'DELEGATED')
  await preStep(h, agent, { provider: 'custom', model: M }, { turn: 2, step: 1 })
  await h.onFail({ ...payload(agent, dead()), turn: 2 }, async () => 'DELEGATED')
  check('v0.6: no stale re-presentation on a later turn', agent.injected.length === 1)
}
{
  // turn mismatch: capture turn 1, fail turn 2 -> nothing injected
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  await preStep(h, agent, { provider: 'custom', model: Q }, { messages: [userMsg('hi')], turn: 1 })
  await h.onFail({ ...payload(agent, dead()), turn: 2 }, async () => 'DELEGATED')
  check('v0.6: cross-turn capture is not injected', agent.injected.length === 0)
}
{
  // system-sourced messages are not the user's prompt
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  await preStep(h, agent, { provider: 'custom', model: Q }, {
    turn: 1,
    messages: [
      { role: 'user', source: { kind: 'plugin:auto-continue' }, content: [{ type: 'text', text: 'continue' }] },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ctx' }] },
    ],
  })
  await h.onFail({ ...payload(agent, dead()), turn: 1 }, async () => 'DELEGATED')
  check('v0.6: plugin/runtime-context messages are not re-presented', agent.injected.length === 0)
}
{
  // multi-step turn: capture survives a later step without new user messages
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  await preStep(h, agent, { provider: 'custom', model: Q }, { messages: [userMsg('hi')], turn: 1, step: 1 })
  await preStep(h, agent, { provider: 'custom', model: Q }, { turn: 1, step: 2 })
  await h.onFail({ ...payload(agent, dead()), turn: 1, step: 2 }, async () => 'DELEGATED')
  check('v0.6: later tool step still re-presents the turn prompt', agent.injected.length === 1 && agent.injected[0].content?.[1]?.text === 'hi')
}

// --- v0.8 proactive dead-model avoidance ---
{
  // THE USER'S SCENARIO: a dead-model failure somewhere arms the host-wide
  // cache; a NEW session whose current model is that dead model switches
  // BEFORE the turn starts (inbox insertion), so no failed turn ever happens.
  const h = await setup(cfg)
  const agentA = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agentA, dead()), async () => 'DELEGATED')
  check('v0.8: failover fired (arms the dead cache)', agentA.selected?.model === Q)
  const agentB = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'low' })
  h.onInbox({ agent: agentB, message: { role: 'user', content: [] } })
  check('v0.8: inbox on known-dead model switches proactively', agentB.selected?.model === Q)
  check('  proactive switch omits effort when target level unknown', agentB.selected?.reasoningEffort === undefined)
}
{
  // A model never seen failing is untouched.
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: Q })
  h.onInbox({ agent, message: {} })
  check('v0.8: unknown-healthy model is not switched', agent.selected === undefined)
}
{
  // Expired entries give the model another chance; reactive failover still works.
  const h = await setup({ ...cfg, deadModelTtlMs: 1 })
  const agentA = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agentA, dead()), async () => 'DELEGATED')
  await new Promise((r) => setTimeout(r, 5))
  const agentB = makeAgent({ provider: 'custom', model: M })
  h.onInbox({ agent: agentB, message: {} })
  check('v0.8: expired dead entry does not switch proactively', agentB.selected === undefined)
  const res = await h.onFail(payload(agentB, dead()), async () => 'DELEGATED')
  check('  reactive failover still catches a still-dead model', res === undefined && agentB.selected?.model === Q)
}
{
  // deadModelTtlMs: 0 disables proactive avoidance entirely.
  const h = await setup({ ...cfg, deadModelTtlMs: 0 })
  const agentA = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agentA, dead()), async () => 'DELEGATED')
  const agentB = makeAgent({ provider: 'custom', model: M })
  h.onInbox({ agent: agentB, message: {} })
  check('v0.8: ttl 0 disables proactive avoidance', agentB.selected === undefined)
}
{
  // Transient (non dead-model) failures trigger failover but do NOT arm the cache.
  const h = await setup(cfg)
  const agentA = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agentA, { message: '502 bad gateway', code: 'SERVER' }), async () => 'DELEGATED')
  const agentB = makeAgent({ provider: 'custom', model: M })
  h.onInbox({ agent: agentB, message: {} })
  check('v0.8: transient failure does not arm dead cache', agentA.selected?.model === Q && agentB.selected === undefined)
}
{
  // Proactive route choice skips other known-dead routes.
  const T = 'test-model-tertiary'
  const three = { provider: 'custom', models: [{ model: M }, { model: T }, { model: Q }] }
  const h = await setup(three)
  const a1 = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(a1, dead()), async () => 'DELEGATED')   // M dead; selects T
  const a2 = makeAgent({ provider: 'custom', model: T })
  await h.onFail(payload(a2, dead()), async () => 'DELEGATED')   // T dead; selects Q
  const agentC = makeAgent({ provider: 'custom', model: M })
  h.onInbox({ agent: agentC, message: {} })
  check('v0.8: proactive choice skips other dead routes', agentC.selected?.model === Q)
}
{
  // Robustness: malformed payloads never throw.
  const h = await setup(cfg)
  let ok = true
  try {
    h.onInbox({})
    h.onInbox({ agent: {} })
    h.onInbox({ agent: { model: undefined } })
  } catch { ok = false }
  check('v0.8: inbox listener survives malformed payloads', ok)
}
{
  // Regression: a frozen failure object (production shape) still fails over cleanly.
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M })
  const failure = Object.freeze(dead('frozen raw text'))
  const res = await h.onFail(payload(agent, failure), async () => 'DELEGATED')
  check('v0.8: frozen failure still fails over (no mutation attempted)',
    res === undefined && agent.selected?.model === Q && failure.message === 'frozen raw text')
}

// --- v0.9: UNSUPPORTED_REASONING_EFFORT trigger, host-wide effort memory, dead-skip ---
{
  // The default-thinking dead-model failure (local effort validation) triggers failover.
  const h = await setup(cfg)
  const agent = makeAgent({ provider: 'custom', model: M })
  const res = await h.onFail(payload(agent, { message: 'pi-ai provider "custom" model "mistral-5-nano" does not support reasoning effort "off"', code: 'UNSUPPORTED_REASONING_EFFORT' }), async () => 'DELEGATED')
  check('v0.9: UNSUPPORTED_REASONING_EFFORT triggers failover', res === undefined && agent.selected?.model === Q)
}
{
  // It is NOT a dead-model signal: the model is not cached dead (proactive path leaves it alone).
  const h = await setup(cfg)
  const agentA = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agentA, { message: 'does not support reasoning effort "off"', code: 'UNSUPPORTED_REASONING_EFFORT' }), async () => 'DELEGATED')
  const agentB = makeAgent({ provider: 'custom', model: M })
  h.onInbox({ agent: agentB, message: {} })
  check('v0.9: effort failure does not arm the dead cache', agentB.selected === undefined)
}
{
  // Host-wide effort memory: a level observed in session A is used when session B fails over to it.
  const h = await setup(cfg)
  const agentA = makeAgent({ provider: 'custom', model: Q, reasoningEffort: 'xhigh' })
  await preStep(h, agentA, { provider: 'custom', model: Q, reasoningEffort: 'xhigh' })  // user choice, recorded host-wide
  const agentB = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agentB, dead()), async () => 'DELEGATED')
  check('v0.9: host memory crosses sessions (qwen returns at xhigh)', agentB.selected?.model === Q && agentB.selected?.reasoningEffort === 'xhigh')
}
{
  // Contamination guard: a plugin-made selection is not laundered into host memory.
  const pinned = { provider: 'custom', models: [{ model: M, reasoningEffort: 'low' }, { model: Q }] }
  const h = await setup(pinned)
  const agentA = makeAgent({ provider: 'custom', model: Q })
  await h.onFail(payload(agentA, dead()), async () => 'DELEGATED')   // Q fails -> M at entry-pin low; myChoices[qwen4]... wait M is target
  check('v0.9: entry pin still wins', agentA.selected?.model === M && agentA.selected?.reasoningEffort === 'low')
  // Observe the plugin-made selection at pre-step: must NOT be recorded as a user choice.
  const agentB = makeAgent({ provider: 'custom', model: M, reasoningEffort: 'low' })
  await preStep(h, agentB, { provider: 'custom', model: M, reasoningEffort: 'low' })
  // Now fail over to M from a dead-cached Q... Q is dead (dead() above); use proactive from Q instead:
  const agentC = makeAgent({ provider: 'custom', model: Q })
  h.onInbox({ agent: agentC, message: {} })
  check('v0.9: plugin-made selection not laundered into host memory', agentC.selected?.model === M && agentC.selected?.reasoningEffort === 'low')
}
{
  // Reactive failover skips dead routes (no dead<->broken ping-pong).
  const T = 'test-model-tertiary'
  const three = { provider: 'custom', models: [{ model: M }, { model: Q }, { model: T }] }
  const h = await setup(three)
  const a1 = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(a1, dead()), async () => 'DELEGATED')   // M dead-cached; selects Q
  const a2 = makeAgent({ provider: 'custom', model: T })
  await h.onFail(payload(a2, dead()), async () => 'DELEGATED')   // T fails; next candidates [M(dead), Q] -> must skip M
  check('v0.9: reactive failover skips dead routes', a2.selected?.model === Q)
}

// --- v0.10: persistent dead cache ---
const fs = await import('node:fs')
const CACHE = '/tmp/mf-test-dead-cache.json'
{
  fs.rmSync(CACHE, { force: true })
  // Mark dead -> file written; fresh plugin instance ("restart") hydrates dead.
  const h1 = await setup({ ...cfg, deadCacheFile: CACHE })
  const a1 = makeAgent({ provider: 'custom', model: M })
  await h1.onFail(payload(a1, dead()), async () => 'DELEGATED')
  check('v0.10: markDead writes the cache file', fs.existsSync(CACHE))
  const h2 = await setup({ ...cfg, deadCacheFile: CACHE })
  const a2 = makeAgent({ provider: 'custom', model: M })
  h2.onInbox({ agent: a2, message: {} })
  check('v0.10: dead state survives a restart (proactive switch on fresh instance)', a2.selected?.model === Q)
}
{
  // Expired entries are dropped at load (TTL travels with the entry).
  fs.rmSync(CACHE, { force: true })
  fs.writeFileSync(CACHE, JSON.stringify({ [`custom|${M}`]: Date.now() - 1000 }))
  const h = await setup({ ...cfg, deadCacheFile: CACHE })
  const agent = makeAgent({ provider: 'custom', model: M })
  h.onInbox({ agent, message: {} })
  check('v0.10: expired entry not hydrated (model gets another chance)', agent.selected === undefined)
}
{
  // Malformed file: ignored, plugin still works (memory-only).
  fs.rmSync(CACHE, { force: true })
  fs.writeFileSync(CACHE, 'not json at all {{{')
  const h = await setup({ ...cfg, deadCacheFile: CACHE })
  const agent = makeAgent({ provider: 'custom', model: M })
  const res = await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.10: malformed cache file ignored, failover still works', res === undefined && agent.selected?.model === Q)
}
{
  // deadCacheFile false => memory-only, no file written.
  fs.rmSync(CACHE, { force: true })
  const h = await setup({ ...cfg, deadCacheFile: false })
  const agent = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  check('v0.10: deadCacheFile false writes nothing', !fs.existsSync(CACHE))
}
fs.rmSync(CACHE, { force: true })

// --- v0.10b: '~/' expansion (sandbox-safe: file-or-warn evidence) ---
{
  const os = await import('node:os')
  const TILDE_NAME = 'mf-test-tilde-cache.json'
  const TILDE = `${os.homedir()}/${TILDE_NAME}`
  try { fs.rmSync(TILDE, { force: true }) } catch {}
  const h = await setup({ ...cfg, deadCacheFile: `~/${TILDE_NAME}` })
  const agent = makeAgent({ provider: 'custom', model: M })
  await h.onFail(payload(agent, dead()), async () => 'DELEGATED')
  const fileThere = fs.existsSync(TILDE)
  const warnThere = h.warns.some((w) => w.includes(TILDE_NAME))
  check('v0.10b: ~ expands to homedir (persisted or attempted there)', fileThere || warnThere)
  try { fs.rmSync(TILDE, { force: true }) } catch {}
}

// v0.11: machine-agnostic defaults — provider filter off by default, every
// bail path logs why, an empty chain is a loud no-op.
{
  const { onFail } = await setup({ provider: '', models: [{ model: 'b' }] })
  const agent = makeAgent({ provider: 'whatever', model: 'a' })
  await onFail(payload(agent, dead('404 model a not found'), 'whatever'), async () => {})
  check('v0.11: provider "" covers any provider (switch happens)', agent.selected?.model === 'b')
}
{
  const { onFail, infos } = await setup({ provider: 'p1', models: [{ model: 'b' }] })
  const agent = makeAgent({ provider: 'p2', model: 'a' })
  await onFail(payload(agent, dead(), 'p2'), async () => {})
  check('v0.11: provider mismatch does not switch', agent.selected === undefined)
  check('v0.11: provider mismatch logs why', infos.some((s) => s.includes('outside the configured filter')))
}
{
  const { onFail, infos, warns } = await setup({ models: [] })
  const agent = makeAgent({ provider: 'custom', model: 'a' })
  await onFail(payload(agent, dead()), async () => {})
  check('v0.11: empty chain does not switch', agent.selected === undefined)
  check('v0.11/v0.12: empty chain with no catalog logs why', infos.some((s) => s.includes('no routes available')))
  check('v0.11: empty chain warns at apply', warns.some((s) => s.includes('stays passive')))
}

// v0.12: empty chain auto-derives from the machine's model catalog.
{
  const services = { modelController: { catalog: async () => ({ groups: [
    { id: 'p1', name: 'P1', models: [{ id: 'm1' }, { id: 'm2' }] },
    { id: 'p2', name: 'P2', models: [{ id: 'm3' }] },
  ] }) } }
  const { onFail, infos } = await setup({ models: [] }, services)
  await new Promise((r) => setTimeout(r, 0))
  check('v0.12: catalog derivation logged once', infos.filter((s) => s.includes('derived')).length === 1)
  const agent = makeAgent({ provider: 'p1', model: 'm1' })
  await onFail(payload(agent, dead(), 'p1'), async () => {})
  check('v0.12: derived chain switches with provider', agent.selected?.provider === 'p1' && agent.selected?.model === 'm2')
}
{
  const services = { llm: { listProviders: () => [{ id: 'p1', name: 'P1' }], listModels: async () => [{ id: 'm1' }, { id: 'm2' }] } }
  const { onFail } = await setup({ models: [] }, services)
  const agent = makeAgent({ provider: 'p1', model: 'm1' })
  await onFail(payload(agent, dead(), 'p1'), async () => {})
  check('v0.12: llm fallback derivation switches', agent.selected?.model === 'm2' && agent.selected?.provider === 'p1')
}
{
  const services = {}
  const { onFail, warns } = await setup({ models: [] }, services)
  let delegated = false
  const agent = makeAgent({ provider: 'p1', model: 'm1' })
  await onFail(payload(agent, dead(), 'p1'), async () => { delegated = true })
  check('v0.12: no catalog stays passive', delegated && agent.selected === undefined)
  check('v0.12: no catalog warns', warns.some((s) => s.includes('stays passive')))
  services.modelController = { catalog: async () => ({ groups: [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }] }) }
  await onFail(payload(agent, dead(), 'p1'), async () => {})
  check('v0.12: late-mounting service derives on next trigger', agent.selected?.model === 'm2')
}
{
  const calls = []
  const services = { modelController: { catalog: async () => { calls.push(1); return { groups: [] } } } }
  const { onFail } = await setup({ models: [{ model: 'x' }] }, services)
  const agent = makeAgent({ provider: 'p1', model: 'dead' })
  await onFail(payload(agent, dead(), 'p1'), async () => {})
  check('v0.12: explicit models never consult the catalog', calls.length === 0 && agent.selected?.model === 'x')
}
{
  const services = { modelController: { catalog: async () => ({ groups: [
    { id: 'p1', models: [{ id: 'm1' }] }, { id: 'p2', models: [{ id: 'm2' }, { id: 'm3' }] },
  ] }) } }
  const { onFail, infos } = await setup({ models: [], provider: 'p2' }, services)
  await new Promise((r) => setTimeout(r, 0))
  const line = infos.find((s) => s.includes('derived')) ?? ''
  check('v0.12: provider filter restricts derivation', line.includes('derived 2 routes') && line.includes('p2/m2') && !line.includes('p1/m1'))
}
{
  const { default: fs } = await import('node:fs')
  const { default: os } = await import('node:os')
  const { default: path } = await import('node:path')
  const tmp = path.join(os.tmpdir(), `mf-v12-${process.pid}.json`)
  const services = { llm: { listProviders: () => [{ id: 'p1' }], listModels: async () => [{ id: 'm1' }, { id: 'm2' }] } }
  const { onFail, onInbox } = await setup({ models: [], deadCacheFile: tmp }, services)
  await new Promise((r) => setTimeout(r, 0))
  const agent = makeAgent({ provider: 'p1', model: 'm1' })
  await onFail(payload(agent, dead(), 'p1'), async () => {})
  check('v0.12 e2e: switch writes dead cache', agent.selected?.model === 'm2' && fs.existsSync(tmp))
  const agent2 = makeAgent({ provider: 'p1', model: 'm1' })
  await onInbox({ agent: agent2, message: {} })
  check('v0.12 e2e: proactive path uses cached derived chain', agent2.selected?.model === 'm2')
  fs.rmSync(tmp, { force: true })
  const { onInbox: onInbox2 } = await setup({ models: [] }, {})
  const agent3 = makeAgent({ provider: 'p1', model: 'm1' })
  await onInbox2({ agent: agent3, message: {} })
  check('v0.12: proactive path never blocks without catalog', agent3.selected === undefined)
}
{
  let boom = true
  const services = { modelController: { catalog: async () => { if (boom) throw new Error('boom'); return { groups: [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }] } } } }
  const { onFail, warns } = await setup({ models: [] }, services)
  let delegated = false
  const agent = makeAgent({ provider: 'p1', model: 'm1' })
  await onFail(payload(agent, dead(), 'p1'), async () => { delegated = true })
  check('v0.12: throwing catalog delegates, warns once', delegated && warns.filter((s) => s.includes('stays passive')).length === 1)
  boom = false
  await onFail(payload(agent, dead(), 'p1'), async () => {})
  check('v0.12: retries derivation on next trigger', agent.selected?.model === 'm2')
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
