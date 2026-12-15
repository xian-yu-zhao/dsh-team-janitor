# Changelog

All notable changes to `@xian-yu-zhao/dsh-team-janitor`. 2.0.0 is the first release that changes the tool surface: `team_sweep` is gone; 3.0.0 drops the Web half and moves to the DSH 0.3 baseline.

## 3.0.0 — DSH 0.3 baseline

### Removed

- **The Web half is gone.** `client.js`, the `dsh.client` manifest section and the `./client` export were removed, and with them the red **已清除 / Cleared** roster in the Web subagent menu. The slot it rendered into (`conversation.session.header.actions.subagent.footer`) disappeared with DSH's session-panel rework in 0.2.2-rc.3, and the maintainer chose not to migrate that dead end. The package is now one pure Host ESM module. `icon.svg` / the `./icon` export and the Plugins-page `locale/*.json` metadata stay.
- **`when`-gated registration is gone.** `tools.register(definition, { when })`, `tools.definitions(agent)` and the `canManageTeam` / `DELEGATION` probe were removed: DSH 0.3 no longer honours `when`, which had silently declared all three tools to every agent, plain leaves included.
- **`createdAt` / `watchingSince` idle detection is gone.** DSH 0.3 strips `createdAt` from `listDescendants` rows, so the old timestamp comparison cannot work.
- **The `team-janitor:hygiene` runtime context is gone**, replaced by the scoped `tool:team-janitor` prompt section (see Changed).

### Changed

- **Baseline moves to DSH 0.3.0-rc.2 and the version gate is now declared.** `package.json` is `3.0.0` (removing the Web half plus the API baseline is breaking) and `engines.dsh` is `"^0.3.0-rc.2"`: a SemVer range compared with the DSH *package* version, accepting 0.3.0-rc.2 and later 0.3.x releases while rejecting 0.2.x / 0.4.0. A mismatched DSH now refuses the plugin with an explicit incompatible-version error instead of letting it degrade silently. The old "no `engines.dsh` on purpose" rationale (DSH compares the field against its package version, not the product number) is obsolete and removed from the docs.
- **Declarations are per agent again — with `include` and events instead of `when`.** The three definitions enter the registry through one `tools.include(source)` whose pure-read `get` / `getAll` consult a `WeakMap` keyed by the agent object itself (the zero-dependency equivalent of DSH's `AgentToolRegistry`). `evaluate(agent)` fills the set at load (`agents.list()`) and on `agent/created`, `agent-preset/selected`, `subagent/start`, `subagent/provider-added` / `-removed` and `tools/change`. The rule is unchanged: tree root, or a delegation tool (`subagent*`) visible in the agent's scope. Default hidden, fail-closed (a probe error hides until the next event); a plain subagent never receives declarations, so only managing agents pay the ~1.5k characters; a preset `restrict({ deny: 'team_*' })` removes tools and nudge together.
- **The hygiene nudge is a scoped prompt section.** `systemPrompt.section({ name: 'tool:team-janitor', order: getSectionOrder('TOOL_SUBAGENT') or 60, interpolate: false, text })` reads only `context.scope`, filters definitions with `tools.get(name, scope)`, and returns '' when scope is undefined or nothing is visible. It no longer registers a runtime `context` contribution and no longer reads `agent` / `toolSet`; `systemPrompt` stays optional.
- **`idle` vs `unknown` now comes from observed starts.** `subagent/start` ids are kept in a bounded 1024-entry FIFO. No result + seen start ⇒ `idle`; no result + not seen (or evicted, or after a restart) ⇒ `unknown`. A `team_restore` that deletes a record leaves `idle` when the start was seen and `unknown` otherwise.
- **`results.json` is unchanged.** Format `version: 1`, 256-entry cap, atomic temp+rename writes, ~500ms coalescing, `.corrupt` quarantine, `persistResults: false` opt-out: no migration needed from 2.x. Close/restore semantics, the single settlement poll and the 1500-character declaration budget are unchanged too.
- **Docs rewritten for the 0.3 baseline.** The README drops the "Web UI: cleared marker" section; DETAIL drops the Web section and describes `include` / events, the scoped section, the start set, and the event-coverage boundary.

### Fixed

- **New members were misreported as `unknown`.** DSH 0.3's `listDescendants` no longer carries `createdAt`, so the 2.x `createdAt >= watchingSince` branch never matched and every member created while the plugin watched, with no result yet, showed `unknown`; the start-based set restores `idle`.
- **Non-root managers lost the hygiene nudge.** `canManageTeam`'s second condition called `tools.definitions(agent)`, which is empty in 0.3, so only the tree root got the sentence. The section now asks `tools.get(name, scope)`, so any delegating agent gets it.
- **The nudge could leak to plain subagents** on request-time context refresh / agent-less assembly: `canManageTeam(undefined)` failed open in 2.x. The section now returns '' without a scope and only advertises tools visible to that scope.
- **Declarations leaked to every agent after the DSH 0.3 upgrade.** DSH 0.3 ignores `register(tool, { when })`, so even plain leaves paid ~1.5k extra characters per model step; per-agent sets restore "only declared to agents that can delegate".

### Testing

- `test/smoke.mjs` was rewritten around the new mechanism: registration asserts exactly one `tools.include` and the unscoped source view (three definitions); declaration tests cover root / delegating / plain agents, the `agent/created`, `agent-preset/selected`, `subagent/provider-added` / `-removed` and `tools/change` flips, fail-closed probe errors with self-healing, and a throwing `agent/created` listener; result tests add `subagent/start` → `idle` and no-start → `unknown`; hygiene tests drive the `systemPrompt.section` text with `{ scope }` only (root / delegating get sentences, plain gets '', a restricted set advertises only visible tools); store tests are kept; packaging assertions pin version `3.0.0`, `engines.dsh === '^0.3.0-rc.2'`, no `dsh.client`, no `./client` export, no `client.js`, no `@deepseek-ai` imports and the unchanged patch row id. The Web-half assertions are gone.

## 2.2.0 — scoped npm name

### Changed

- **The package is `@xian-yu-zhao/dsh-team-janitor`.** It is published to the public registry under the author's scope with `publishConfig.access=public` in `package.json`, so `npm publish` needs no `--access` flag and the package can never be published by accident as restricted.
- **The plugin row id did not move.** `cordis.patch.yml` still inserts `id: team-janitor`, so per-row config written for earlier releases keeps applying after the upgrade; only `name:` (the package specifier) is now scoped.
- **The Web module id follows the package name** (`client.js`: `id: '@xian-yu-zhao/dsh-team-janitor'`), matching the convention every other DSH client bundle follows.
- **The unscoped `dsh-team-janitor` (all versions, last 2.1.0) is deprecated.** Install the scoped name instead; the tool names, their schemas and the on-disk results file (`<DSH_HOME>/team-janitor/results.json`) are unchanged, so no data migration is needed.

### Testing

- Packaging assertions now pin the scoped name, `publishConfig.access`, the patch `name:` and the client module id to the same string, so a future rename cannot leave one of them stale. No runtime behaviour changed in this release.

## 2.1.0 — results survive a restart

### Added

- **The result cache is mirrored to disk.** `<DSH_HOME>/team-janitor/results.json` (`DSH_HOME` first, `~/.dsh` otherwise) holds `{ version: 1, updatedAt, results: { "<member id>": { stopReason, endedAt, excerpt, runId } } }`. The plugin reads it once at activation and merges it into the in-memory cache, so a restarted or reloaded plugin still answers `done` / `failed` / `refused` / `aborted` / `closed` with last words instead of falling back to `unknown`.
  - Writes are atomic (`results.json.tmp` → `rename`), coalesced into one ~500ms window per burst, capped at the same 256 newest records as memory, flushed right away by `team_restore` (which deletes a record), and flushed on plugin unload. The write timer is `unref`-ed so it never keeps the host alive.
  - A file that is not valid JSON, carries another `version`, or has the wrong shape is renamed to `results.json.corrupt`, one warning is logged, and the plugin starts with an empty cache — activation never fails on a bad file. Read/write errors (permissions, full disk) log and leave the in-memory cache working.
- **`persistResults` (default `true`)** — set it to `false` in the plugin config to keep results in memory only. It is read from `apply(ctx, config)`; the plugin declares no `Config` schema because a schema requires `@deepseek-ai/schemastery`, which the no-`@deepseek-ai` rule forbids. DSH's loader passes the raw patch config through when no schema exists, so the value works from `cordis.patch.yml` / the profile patch — but there is no rendered form field for it.

### Changed

- `unknown` now means "no record in memory **and** none on disk". A member the plugin has never seen (it ended before the plugin first ran) still projects to `unknown`; anything with a record projects from its `stopReason`.
- `team_overview`'s description says so: `unknown` = no record in memory or on disk, saved results survive restarts (declarations stay within the 1500-character budget: 1486).
- `team_close` no longer appends "slot released" to a `settled` row. A member usually releases its slot when it finishes, long before it is closed, so the phrase implied that closing frees concurrency. The row now says `settled`, and the `settled` field keeps its meaning: the target is no longer in the agents registry.
- Privacy is documented: the results file stores a 100-character excerpt of each member's final reply, and **uninstalling the plugin does not delete it**.
- The competitor table now marks unverified cells as 介绍页未提及 instead of a bare `No` (the same convention its Dependencies column already used).
- The "Token-gated" advantage is qualified: the saved declarations only exist in profiles where a child cannot delegate; where children may nest, the saving is just the removed `team_sweep`.
- Install docs mention both reload paths: disable + re-enable the plugin (`plugin_manager set_plugin`) re-imports the Host half, and a full DSH restart works too.

### Testing

- `test/smoke.mjs` grows to 195 checks. New: a coalesced write with the documented file shape; a simulated restart reading the file back (persisted `done` / `aborted` / `refused`, and `unknown` only where no record exists); corrupt and wrong-version files quarantined without failing activation; `team_restore` deleting the record from the file; the 256-entry cap on disk; `persistResults:false` writing nothing. Every case runs under an OS temp directory (`DSH_HOME` is injected per harness), so the real `~/.dsh/team-janitor` is never touched. Packaging assertions also pin "one file write only, atomic, never deletes, no session-log access, no `node:` import in `client.js`".

## 2.0.0 — results instead of residency (breaking)

### Removed

- **`team_sweep` is gone.** It duplicated `team_close` and its "preview, then execute" round-trip cost an extra model turn. Migration: replace `team_sweep({ preview: false })` with `team_close({ agents: [...] })` using the names from `team_overview`, and drop the preview call entirely — `team_close` already returns one `outcome` row per target, so a mistyped name costs one refused/unknown row, not a whole extra round-trip. `includeRunning` has no replacement: `team_close` accepts running members by name, but `team_overview` no longer offers them in `closable`.
- The `parked` / `settled` residency vocabulary is gone from `team_overview` (see below); the `settled` / `resident` / `unobserved` counters went away with `team_sweep`.

### Changed

- **`team_overview` is a result view.** One row per member: `name [status]` + last words, where `status` is `running` | `done` | `failed` | `refused` | `aborted` | `idle` | `closed` | `unknown`. The gap it closes is real: `list_agents` reports `inactive`, and its own description warns that inactive "does not indicate task completion, success, or failure".
- **The `lastWords` cache became a result cache.** `subagent/end` now records `{ stopReason, endedAt, excerpt, runId }` per member (256-entry FIFO, invalidated on restore, 100-char excerpt) instead of plain words. `stopReason` is projected as `completed→done`, `error→failed`, `max-tokens→failed`, `refusal→refused`, `aborted→aborted`; unknown backend variants project to `unknown` and are rendered verbatim (`[unknown: <reason>]`).
- **`unknown` is preferred over a guessed `done`.** The cache is process-local, so it is lost on restart. A member with no record whose catalog row predates the plugin's start is `unknown`; only a row created while the plugin was watching may be `idle`.
- **Archived wins.** An archived member reports `closed` and still shows its last recorded result (`result: done|failed|…`) and last words.
- **`closable`** now lists the caller's finished-or-unobserved descendants, recorded outcomes first, and excludes running members (closing a running member is still possible by name).
- **Every tool is gated by `when`.** A tool is declared only for an agent that can spawn subagents (a `subagent*` tool visible in its scope) or that owns the live subagent-tree root; a plain child receives no declarations and no hygiene nudge. Measured with `dsh-tools` 0.2.2-rc.5: `when` false excludes a tool from both declarations and dispatch, and `tools.get(name, scope, toolSet)` agrees — the hygiene context re-applies the gate because request-time context refresh carries no `toolSet`.
- **Tool declarations shrank to ~1475 characters total** (from ~3200 for four tools), so a delegating agent pays about half the roster tokens.
- Ordering fix in `team_close` / `team_restore`: the self and tree-root refusals are checked before the catalog lookup. The root is not a member of its own descendant list, so it used to be reported as `unknown` ("no such member") instead of `refused`.

### Added

- `test/smoke.mjs` grows to 158 checks: every status projection, the `unknown` scenarios (no record / archived with a historical result / unknown backend variant), `when` allow-and-deny paths, hygiene consistency with the visible tool set, the removed-tool sweep across shipped files, and a hard assertion that the three declarations stay ≤1500 characters.

## 1.1.5 — correctness, tokens, and a real test suite

### Fixed

- **`team_sweep` could close the caller itself.** The subtree walk included the caller's own node (`idsUnder` started at the node and accepted `id === owner`), so a subagent that swept could archive itself. The walk is now strictly under the owner, and `team_sweep` additionally skips the caller.
- **`team_overview` offered uncloseable siblings as `closable`.** Rows still cover the whole tree for context, but `closable` now only lists the caller's own descendants — anything else would be refused by `team_close`.
- **`team_restore` accepted a self-restore**, which then failed inside `sendMessage` with `UNAUTHORIZED`; it is now refused with a clear detail. `team_restore` + `prompt` on a one-shot/external child is refused *before* the archive is touched.
- **Cancellation was reported as a verdict.** An aborted `team_close` used to report `still resident`; it now reports `settlement not observed (call cancelled)`, and `team_sweep` counts such rows in `unobserved` instead of folding them into `resident`.
- **An unmatched name was diagnosed as "not your descendant".** A typo is now reported as `unknown` instead of inviting a retry with another name.
- **Stop wording was overstated.** Say `stop requested` — `archiveSession` dispatches cancellation and returns, it does not await the stops.
- **`inject` hard-required optional services.** `agents` and `systemPrompt` are now read with `ctx.get()` + guards, so a composition without them loads the plugin (status/settlement degrade) instead of dropping it at activation. Activation also verifies `rootOf` / `listDescendants` / `resolveName` before registering anything.

### Token efficiency

- One settlement poll budget per call instead of one per target: closing twelve members costs ~2s in total, not ~2s each.
- Tool descriptions trimmed (~1.1 KB → ~0.5 KB total) and the `team-janitor:hygiene` context rebuilt from the tools that are actually visible, in under 260 characters.
- `team_overview` gained `lastWords:false` for large trees; running members hide stale closing words; closing words are capped at 100 characters; the rendered roster no longer repeats the root id, the legend line, or a session id that equals the name.

### Changed

- The `lastWords` cache is bounded (256 entries, FIFO) and invalidated on restore, so a reopened member never shows the previous run's words as final.
- `team_close` rows carry a structured `settled` boolean; `outcome` values are enumerated in the output schema.
- `engines.dsh` is **not** declared, and the reason is worth recording: DSH's version gate compares that field against its package version (`0.2.2-rc.5` for the 44.7.0 build), not against the `44.7.0` product number. Declaring `>=44.7.0` made profiles refuse to load the plugin ("incompatible with dsh 0.2.2-rc.5 … profile startup denies it"). The supported build is documented instead.
- Docs are precise about the archive set being **profile-global**: the Host view answers "is this session archived in this profile", the per-conversation scope belongs to the Web marker only. `workspaceRegistry` absence produces an explicit tool error rather than a silent no-op.

### Added

- `test/smoke.mjs` — a zero-dependency test suite (104 checks) that drives the Host half against a fake Cordis context: tool registration, roster statuses, `closable` scope, settlement verdicts, dedupe, refusal paths, cancellation, restore-and-continue, plus packaging invariants (no `@deepseek-ai` imports, bundle/web manifest, shipped files).
- `npm run check` / `npm run test` / `npm run verify`, and a GitHub Actions workflow running them on Node 20 and 22.
- This changelog.

## 1.1.4

- `team_overview` distinguishes `parked` (registered idle, slot may be held) from `settled` (disposed, slot released) and orders `closable now` accordingly.
- `team_close` polls ~2s after archiving and reports the observed settlement.
- `team_sweep` returns per-failure rows in `failuresDetail`.
- `team_restore` accepts an optional `prompt` for restore-and-continue.
- New browser half: a red **已清除 / Cleared** roster in the subagent catalog menu footer, driven by the live Workspace archive stream.

## 1.1.3

- Target DSH 44.7.0 (`@deepseek-ai/dsh-subagent` 0.2.2-rc.5).
- Dropped the plugin's own `agent/pre-step` archive gate: built-in gates now cover self-archived sessions and managed ancestors.
- Reworded tool descriptions so closing no longer promises a freed capacity slot.

## 1.1.2

- First clean npm release: strips the UTF-8 BOM that made strict JSON parsing reject 1.1.0 / 1.1.1 (both deprecated).

## 1.1.0

- Initial release: `team_overview` / `team_close` / `team_sweep` / `team_restore`.
