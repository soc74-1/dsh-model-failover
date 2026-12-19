# Installing dsh-model-failover on another machine

## 1. Copy the bundle folder (optional — see step 4 for the no-clone route)

Clone the repo on the target machine (or copy this folder by any means):

```
git clone https://github.com/<you>/dsh-model-failover.git && cd dsh-model-failover
```

Everything needed is `index.js`, `cordis.patch.yml`, `package.json`,
`locale/`, `icon.svg` (`docs/` is optional). Development notes and local
rollback backups are intentionally not part of the repository. Keep the
folder in a stable location: `install_bundle` links it (it does not copy
the files).

## 2. Prerequisites on the target machine

- DSH installed (developed and verified against 0.2.2-rc.5; the hooks it
  uses — `agent/inbox/inserted`, `agent/pre-step`, `agent/request-error` —
  belong to that version family).
- A DSH profile with an LLM provider serving the models in the chain.

## 3. (Optional) Adapt `cordis.patch.yml`

Only to override the auto-derived chain or restrict providers. With the
shipped defaults a fresh machine works out of the box: install → restart
→ done (the chain derives itself from the machine's model catalog).

- `provider:` — optional filter. The shipped default `""` covers ANY
  provider the session uses (the safe default on a new machine); set a
  provider id (e.g. `custom`) to restrict the chain to one.
- `models:` — optional override of the auto-derived chain: list the models
  YOUR LLM server serves in failover order (order wraps around). Empty
  (default) = derived at runtime from the machine's model catalog.
  Pin `reasoningEffort` per entry to force a level.
- `deadCacheFile:` — the default `~/.dsh/model-failover-dead-models.json`
  is portable (`~` expands to the running user's home). Set `false` for
  memory-only (dead list resets on restart).

Installing straight from GitHub (step 4, option A) uses the repository's
values as-is; adapt afterwards by editing the `model-failover` row in the
target profile's `cordis.patch.yml` (the row lives there after any
install) and restarting DSH.

## 4. Install

Either way works; both apply to every session in the profile and survive
restarts:

- **Option A — straight from GitHub (no clone):** in DSH, **Plugins →
  Add plugin**, paste the repository address:

      https://github.com/<you>/dsh-model-failover

  DSH checks github.com connectivity first, then clones the default
  branch and installs the bundle. A public repo needs no credentials;
  the same box also accepts an npm package name or an absolute local
  path.
- **Option B — from a copied folder:**
  - **Web GUI:** Plugins → **Add plugin** → select the copied folder.
  - **The DSH agent on that machine:** ask it to install the bundle with
    `plugin_manager` `install_bundle` and the folder's absolute path as
    `target`.

Check the result: the install response should report
`application: "applied"` with empty `warnings`, and the **model-failover**
row should appear enabled under Plugins.

## 5. Recommended companion: dsh-auto-continue

This plugin performs the model switch. The seamless re-drive of the failed
turn (the automatic "continue" that lets the new model answer the original
prompt without you typing again) is done by **dsh-auto-continue**. Install
it on the target machine too, enable it (quick mode on), and make its
error-codes list include:

```
invalid_request_error, pi_ai_error, server, transport, timeout,
stream_closed, malformed_response, unknown_model, model_unsupported,
http_404, unsupported_reasoning_effort
```

(Its settings live in `~/.dsh/dsh-auto-continue.json`, loaded once at
startup; the GUI/settings panel can edit them live.)

Machines that installed an earlier release may carry a shorter error-codes
list; extend it to the full set above once (live-editable in dsh-auto-
continue's settings panel — its settings file loads at startup only).

## 6. Verify

1. New session → send a message on a model the server does not serve →
   one failed turn, then the automatic switch; with auto-continue armed the
   fallback model answers the original prompt on its own.
2. Start another new session on the same dead model → **no error, no
   notice**: the session is switched before the turn starts (the dead list
   is cached persistently).

## Notes and limits

- The FIRST failure of a model on a given machine always shows one error
  row — nothing knows the model is dead until something tries it. After
  that it is silent for `deadModelTtlMs` (default 10 minutes; the entry
  survives restarts and reinstalls; expired entries give the model another
  chance).
- Thinking levels: a switched-to model runs at the level you last used it
  at (remembered host-wide, from your picker choices only); a model never
  observed runs at its own profile default. The failed model's level is
  never carried over.
- Rollback on the target: Plugins → remove (or disable) the row, or
  `plugin_manager remove_bundle @local/dsh-model-failover`.
- The bundle has no npm dependencies and no build step; it is one
  dependency-free `index.js`.