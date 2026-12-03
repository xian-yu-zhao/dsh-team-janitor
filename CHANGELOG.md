# Changelog

All notable changes to `@xian-yu-zhao/dsh-team-janitor`. 2.0.0 is the first release that changes the tool surface: `team_sweep` is gone.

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
