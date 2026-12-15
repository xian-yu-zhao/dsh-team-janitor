/**
 * @xian-yu-zhao/dsh-team-janitor — team collaboration QoL for DSH.
 *
 * Two things DSH leaves to the model:
 *   - team_overview: each member's *result* (who finished, failed, refused,
 *     aborted) plus its last words — the gap `list_agents` leaves, whose
 *     `inactive` says nothing about completion;
 *   - team_close / team_restore: reversible archiving of used-up members.
 *
 * Mechanism (public APIs only): closing = workspaceRegistry.archiveSession(
 * childId, { stopActivity: true }) — the workspace registry cancels the
 * session's own running turn (agent.cancel({kind:'user'})) and the subagent
 * runtime cancels running descendants (parent cause); the durable session
 * leaves the workspace and team_restore unarchives it. Later model steps are
 * blocked by DSH's built-in session gates (self-archived plus managed-ancestor
 * admission) — no plugin gate needed.
 * Declaration (per-agent, fail-closed): the three definitions enter the tool
 * registry through one `tools.include(source)` — a zero-dependency source
 * whose `get`/`getAll` read a WeakMap keyed by the agent object itself. An
 * `evaluate` pass runs at load and from agent/tool lifecycle events, giving an
 * agent the definitions only when it owns its live subagent tree root or its
 * scope already sees a delegation tool (`subagent`, `subagent_fork`,
 * `subagent_*`). The probe reads the tool registry inside the event callback,
 * never inside the source queries. Until the first evaluation, and whenever a
 * probe throws, the agent sees nothing; the next event re-evaluates.
 * Hygiene: one scoped `systemPrompt.section` (`tool:team-janitor`) reads only
 * `context.scope` and advertises exactly the team_* tools `tools.get(name,
 * scope)` reports visible to that scope.
 * Result cache: `subagent/end` carries { runId, id, stopReason,
 * lastAssistantMessage? }; results are held in a 256-entry FIFO `Map` and
 * mirrored to `<DSH_HOME>/team-janitor/results.json` (atomic temp+rename,
 * ~500ms coalesced writes), so a restart or a plugin reload still answers
 * "how did it end?".
 * Idle vs unknown: a run this process has seen begin (`subagent/start`, kept
 * in a bounded 1024-entry FIFO `started` map) with no result record is `idle`;
 * a member with neither a start record nor a result record is `unknown` —
 * never a guessed `done`.
 * Capacity honesty: a normally finished subagent settles by itself and frees
 * its slot; archiving an idle member does not guarantee a freed slot when
 * parked input remains in its inbox (no public dispose/inbox-clear API).
 * No @deepseek-ai imports on purpose: fully self-contained ESM (Node built-ins
 * are the only imports).
 * @module dsh-team-janitor
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TEXT = (text) => [{ type: 'text', text }]

export const name = 'team-janitor'
/* Hard dependencies only: `agent`-registry access and `systemPrompt` are read
   with ctx.get(name) + undefined guards, so a composition without them still
   loads (status/settlement degrade, no hygiene nudge) instead of dropping the
   whole plugin at activation time. */
export const inject = ['tools', 'subagents']

/* ------------------------------------------------------------------ */
/* result vocabulary                                                   */
/* ------------------------------------------------------------------ */

/**
 * How a subagent run's `stopReason` projects onto the roster vocabulary.
 * Known reasons (dsh-subagent `SubagentStopReasonMap`): completed, aborted,
 * error, max-tokens, refusal. The union is merge-extensible, so an unknown
 * variant projects to 'unknown' — never guessed into 'done'.
 */
const RESULT_STATUS = Object.freeze({
  completed: 'done',
  error: 'failed',
  'max-tokens': 'failed',
  refusal: 'refused',
  aborted: 'aborted',
})

/** Roster vocabulary: result first, residency only where it is all we know. */
const STATUS_VALUES = ['running', 'done', 'failed', 'refused', 'aborted', 'idle', 'closed', 'unknown']

/** The stop reason a status already implies; any other reason is rendered too. */
const CANONICAL_REASON = Object.freeze({
  done: 'completed',
  failed: 'error',
  refused: 'refusal',
  aborted: 'aborted',
})

/** Closing order: members with a recorded outcome first, unobserved ones after. */
const CLOSE_RANK = Object.freeze({
  done: 0, failed: 0, refused: 0, aborted: 0, idle: 1, unknown: 1,
})

/** Roster tokens are paid on every call: keep only enough to judge "used up?". */
const EXCERPT_LIMIT = 100
/** Bounded derived cache — a long-lived session can see thousands of runs. */
const RESULT_LIMIT = 256

/** Delegation tools register as `subagent`, `subagent_fork`, or a custom `subagent_*`. */
const DELEGATION_TOOL = /^subagent(?:[_-]|$)/

/* Durable mirror of the result cache: one small JSON file owned by the plugin. */
const RESULTS_DIR = 'team-janitor'
const RESULTS_FILE = 'results.json'
const RESULTS_VERSION = 1
/** Coalesce a burst of runs into one write instead of one write per run. */
const WRITE_DELAY_MS = 500

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** Whether a member's turn is in flight, from the agents registry when available. */
function isRunning(agents, id, entry) {
  if (typeof agents?.get === 'function') {
    const agent = agents.get(id)
    if (agent !== undefined) return agent.status === 'running'
  }
  /* Without the agents registry the catalog row is the only evidence. */
  return entry?.activity === 'running'
}

/**
 * Roster status of one member: result first, then residency, and `unknown`
 * whenever the process-local caches cannot answer the question.
 */
function memberStatus({ archived, results, agents, id, entry, started }) {
  if (archived.has(id)) return 'closed'
  if (isRunning(agents, id, entry)) return 'running'
  const record = results.get(id)
  if (record !== undefined) return RESULT_STATUS[record.stopReason] ?? 'unknown'
  /* No record. `started` is the bounded event log of runs this process has
     seen begin: a member we watched start but never saw end is 'idle'; one
     that predates the plugin (or was trimmed out) is 'unknown' — never a
     guessed 'done'. */
  if (started.has(id)) return 'idle'
  return 'unknown'
}

/**
 * Ids of catalog entries that hang strictly under `ownerId` (owner excluded).
 * `entries` are listDescendants rows; diagnostics have no reliable parentId
 * and are treated as under their recorded parent when reachable.
 */
function idsUnder(entries, rootId, ownerId) {
  const parentOf = new Map()
  for (const entry of entries) {
    if (entry.kind === 'diagnostic') continue
    parentOf.set(entry.id, entry.parentId)
  }
  const under = new Set()
  for (const id of parentOf.keys()) {
    /* Strictly under: the owner itself is never in its own subtree. */
    if (id === ownerId) continue
    let cursor = id
    const seen = new Set()
    let ok = false
    while (!seen.has(cursor)) {
      seen.add(cursor)
      if (cursor === ownerId) { ok = true; break }
      const next = parentOf.get(cursor)
      if (next === undefined) break
      cursor = next
    }
    if (ok) under.add(id)
  }
  return under
}

/** Names of running catalog entries inside `ids` (bounded, stable order). */
function runningNames(entries, agents, ids) {
  const names = []
  for (const entry of entries) {
    if (!ids.has(entry.id)) continue
    if (entry.kind === 'diagnostic') continue
    if (isRunning(agents, entry.id, entry)) names.push(entry.path ?? entry.id)
  }
  return names
}

/**
 * Shared settlement poll over many ids: one timer loop with a single budget,
 * so closing 12 members costs ~2s in total instead of ~2s per member. Resolves
 * Map<id, true|false|'cancelled'> — true once the id left the agents registry
 * (disposed ⇒ slot released), false when the budget ran out with the member
 * still resident, 'cancelled' when the call was aborted before a verdict (an
 * aborted call must not claim an unobserved outcome). When the agents service
 * is unavailable the map is empty (settlement cannot be observed at all).
 * Plain setTimeout polling — no dependencies, honors exec.signal.
 */
function settleMany(agents, ids, signal, budgetMs = 2000, stepMs = 200) {
  const state = new Map()
  if (typeof agents?.get !== 'function' || ids.length === 0) return Promise.resolve(state)
  return new Promise((resolve) => {
    const deadline = Date.now() + budgetMs
    const tick = () => {
      let pending = 0
      for (const id of ids) {
        if (state.has(id)) continue
        if (!agents.get(id)) state.set(id, true)
        else pending += 1
      }
      if (signal?.aborted) {
        for (const id of ids) if (!state.has(id)) state.set(id, 'cancelled')
        return resolve(state)
      }
      if (pending === 0 || Date.now() >= deadline) {
        for (const id of ids) if (!state.has(id)) state.set(id, false)
        return resolve(state)
      }
      setTimeout(tick, stepMs)
    }
    tick()
  })
}

/**
 * One rendered roster row: `name [status]`, optional label/session, the raw
 * stop reason when it is not what the status already says, and last words.
 */
function line(row) {
  const derived = row.stopReason === undefined ? undefined : (RESULT_STATUS[row.stopReason] ?? 'unknown')
  /* Show the raw reason whenever the status alone would not say it: a token
     ceiling reads as `failed` too, and an unseen backend variant as `unknown`. */
  const tag = row.stopReason !== undefined && row.status !== 'closed' && CANONICAL_REASON[row.status] !== row.stopReason
    ? `${row.status}: ${row.stopReason}`
    : row.status
  const parts = [`${row.name} [${tag}]`]
  if (row.label !== undefined) parts.push(`— ${row.label}`)
  if (row.session !== undefined && row.session !== row.name) parts.push(`(${row.session})`)
  /* An archived member still answers "how did its last run end?". */
  if (row.status === 'closed' && derived !== undefined) {
    parts.push(CANONICAL_REASON[derived] === row.stopReason ? `result: ${derived}` : `result: ${derived} (${row.stopReason})`)
  }
  if (row.last !== undefined) parts.push(`last: “${row.last}”`)
  return parts.join(' ')
}

/** Defensive excerpt extraction for the run's last assistant message. */
function excerptOf(value) {
  let text = ''
  if (typeof value === 'string') text = value
  else if (Array.isArray(value)) {
    text = value
      .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
      .join(' ')
  } else if (value && typeof value === 'object') {
    if (typeof value.text === 'string') text = value.text
    else if (Array.isArray(value.content)) text = excerptOf(value.content)
  }
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > EXCERPT_LIMIT ? `${text.slice(0, EXCERPT_LIMIT - 1)}…` : text
}

/** Recursively drop undefined properties so the canonical value stays lossless JSON. */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = plain(item)
    }
    return out
  }
  return value
}

/* ------------------------------------------------------------------ */
/* result store                                                        */
/* ------------------------------------------------------------------ */

/** `<DSH_HOME>/team-janitor`, with `~/.dsh` as the documented fallback. */
function defaultResultsDir() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home.trim() !== '' ? home.trim() : join(homedir(), '.dsh')
  return join(base, RESULTS_DIR)
}

/** Keep the newest `RESULT_LIMIT` records: oldest insertion goes first. */
function trimResults(map) {
  while (map.size > RESULT_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return map
}

/** Coerce one persisted record; undefined when it cannot answer "how did it end?". */
function readRecord(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (typeof value.stopReason !== 'string' || value.stopReason === '') return undefined
  return {
    stopReason: value.stopReason,
    endedAt: Number.isFinite(value.endedAt) ? value.endedAt : 0,
    excerpt: typeof value.excerpt === 'string' ? value.excerpt : '',
    runId: typeof value.runId === 'string' ? value.runId : undefined,
  }
}

/**
 * The in-memory result cache plus its best-effort durable mirror.
 *
 * Contract: the Map is authoritative and always usable — every filesystem
 * failure only logs, never throws, never blocks a tool call. Loading merges
 * what is on disk into an empty Map (memory therefore wins once events arrive);
 * writes are atomic (temp file + rename) and coalesced into one ~500ms window;
 * a file that is not valid JSON is moved aside to `results.json.corrupt` and the
 * cache starts empty.
 *
 * @param {object} options
 * @param {boolean} options.persist - false keeps everything in memory only.
 * @param {string} options.dir - directory holding `results.json`.
 * @param {(message: string) => void} [options.warn] - best-effort logger.
 */
function createResultStore({ persist, dir, warn }) {
  const file = join(dir, RESULTS_FILE)
  let timer
  let dirty = false

  const note = (message) => {
    try {
      warn?.(message)
    } catch {
      /* logging is best-effort */
    }
  }

  /** Move an unreadable file aside once, so the next run starts clean. */
  function quarantine(why) {
    try {
      renameSync(file, `${file}.corrupt`)
      note(`${why}; moved ${file} to ${file}.corrupt and starting with an empty cache`)
    } catch (error) {
      note(`${why}; cannot move ${file} aside (${error?.message ?? error})`)
    }
  }

  function load() {
    const map = new Map()
    if (!persist) return map
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      /* ENOENT is the normal first run; anything else is worth one line. */
      if (error?.code !== 'ENOENT') note(`cannot read ${file} (${error?.message ?? error}); results stay in memory`)
      return map
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      quarantine(`${file} is not valid JSON (${error?.message ?? error})`)
      return map
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== RESULTS_VERSION
      || parsed.results === null || typeof parsed.results !== 'object') {
      quarantine(`${file} has an unexpected shape (expected version ${RESULTS_VERSION})`)
      return map
    }
    for (const [id, value] of Object.entries(parsed.results)) {
      const record = readRecord(value)
      if (id !== '' && record !== undefined) map.set(id, record)
    }
    return trimResults(map)
  }

  function payload(map) {
    const results = {}
    for (const [id, record] of map) {
      results[id] = {
        stopReason: record.stopReason,
        endedAt: record.endedAt,
        excerpt: record.excerpt,
        ...record.runId === undefined ? {} : { runId: record.runId },
      }
    }
    return `${JSON.stringify({ version: RESULTS_VERSION, updatedAt: Date.now(), results }, null, 2)}\n`
  }

  /** Atomic write: a crash leaves either the old file or the new one, never half. */
  function write(map) {
    if (!persist) return false
    const temp = `${file}.tmp`
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(temp, payload(map), 'utf8')
      renameSync(temp, file)
      dirty = false
      return true
    } catch (error) {
      note(`cannot write ${file} (${error?.message ?? error}); results stay in memory`)
      return false
    }
  }

  /** Mark the cache dirty and coalesce everything in the next window into one write. */
  function save(map) {
    if (!persist) return
    dirty = true
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      if (dirty) write(map)
    }, WRITE_DELAY_MS)
    /* Never keep the host process alive just to flush a cache. */
    timer.unref?.()
  }

  /** Flush right away — a restore removes a record and must not leave it on disk. */
  function saveNow(map) {
    if (!persist) return false
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    return write(map)
  }

  /** Plugin unload: persist whatever the debounce window still holds. */
  function dispose(map) {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (dirty) write(map)
  }

  return { file, load, save, saveNow, dispose }
}

/* ------------------------------------------------------------------ */
/* tools                                                               */
/* ------------------------------------------------------------------ */

function buildTools(ctx, results, started, store) {
  const subagents = ctx.get('subagents')
  const agents = ctx.get('agents')
  const registry = () => {
    const service = ctx.get('workspaceRegistry')
    return service && typeof service.archiveSession === 'function' ? service : undefined
  }

  /** Shared read: live root, catalog rows, archived set, subtree-under map. */
  async function snapshot(caller, signal) {
    const root = subagents.rootOf(caller)
    const entries = await subagents.listDescendants(root.id, signal)
    const service = registry()
    const archived = new Set(service?.archivedSessionIds ?? [])
    return { root, entries, archived, service, under: idsUnder(entries, root.id, caller.id) }
  }

  const overview = {
    name: 'team_overview',
    description:
      'Outcome view of your subagent tree: per member status + last words. '
      + 'list_agents\' inactive says nothing about success, failure, or refusal — this does. '
      + 'Status: running, done, failed, refused, aborted, idle, closed, unknown (no record in memory or on disk; saved results survive restarts). '
      + 'closable = descendants you may close.',
    parameters: {
      type: 'object',
      properties: {
        lastWords: {
          type: 'boolean',
          description: 'Default true.',
        },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                session: { type: 'string', description: 'Session id; omitted from the rendered text when it equals name.' },
                status: { type: 'string', description: `One of ${STATUS_VALUES.join(' | ')}; a read diagnostic contributes its own reason.` },
                label: { type: 'string' },
                stopReason: { type: 'string', description: 'Raw stopReason of the last recorded run (completed | aborted | error | max-tokens | refusal, or a backend variant).' },
                last: { type: 'string', description: 'Last words of the member\'s last recorded run; omitted while it is running.' },
              },
              required: ['name', 'session', 'status'],
            },
          },
          closable: { type: 'array', items: { type: 'string' } },
        },
        required: ['root', 'rows', 'closable'],
      },
      render: (_args, value) => {
        const lines = value.rows.map((row) => line(row))
        if (value.closable.length > 0) lines.push(`closable: ${value.closable.join(', ')}`)
        return TEXT(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) throw new Error('team_overview requires a calling agent (exec.agent was undefined)')
      const showLast = args.lastWords !== false
      const { root, entries, archived, under } = await snapshot(caller, exec.signal)
      const state = { archived, results, agents, started }

      const rootRunning = isRunning(agents, root.id)
      const rows = [{
        name: root.name ?? 'lead',
        session: root.id,
        status: archived.has(root.id) ? 'closed' : rootRunning ? 'running' : 'idle',
        label: 'root agent',
      }]

      const closable = []
      for (const entry of entries) {
        if (entry.kind === 'diagnostic') {
          rows.push({ name: entry.path ?? entry.id, session: entry.id, status: entry.reason ?? 'unavailable' })
          continue
        }
        /* One-shot children are excluded on purpose: the runtime delivers their
           result straight to the parent, so they need no roster row. */
        if (entry.mode !== 'continuable') continue
        const id = entry.id
        const status = memberStatus({ ...state, id, entry })
        const record = results.get(id)
        const row = {
          name: entry.path ?? entry.id,
          session: id,
          status,
          label: entry.label,
          stopReason: record?.stopReason,
          /* While a turn is in flight the recorded result belongs to an older run. */
          last: showLast && status !== 'running' && record?.excerpt ? record.excerpt : undefined,
        }
        rows.push(row)
        if (id === caller.id) continue
        /* Rows cover the whole tree (useful context), but only the caller's own
           finished-or-unobserved descendants are offered: a sibling listed as
           closable would just be refused by team_close, and a running member is
           not "used up" — team_close can still be pointed at it by name. */
        if (!under.has(id) || status === 'closed' || status === 'running') continue
        closable.push({ name: row.name, rank: CLOSE_RANK[status] ?? 1 })
      }
      /* Used-up members first: that is the list the model is about to act on. */
      closable.sort((a, b) => a.rank - b.rank)
      return plain({ root: root.id, rows, closable: closable.map((item) => item.name) })
    },
  }

  const close = {
    name: 'team_close',
    description:
      'Archive subagents you are done with (reversible; nothing deleted) and stop their work. Reports whether each settled. '
      + 'Closed members refuse steps until team_restore. Own descendants only (not yourself or the root).',
    parameters: {
      type: 'object',
      properties: {
        agents: {
          type: 'array',
          items: { type: 'string' },
          description: 'Names or session ids.',
        },
      },
      required: ['agents'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                agent: { type: 'string' },
                session: { type: 'string' },
                outcome: {
                  type: 'string',
                  enum: ['closed', 'already-closed', 'duplicate', 'unknown', 'refused', 'cancelled', 'failed'],
                  description: 'closed = archived now; already-closed = was archived before; duplicate = repeated reference; unknown = no such member; refused = outside your subtree / self / root; cancelled = call aborted; failed = error.',
                },
                detail: { type: 'string' },
                settled: { type: 'boolean', description: 'true = no longer in the agents registry; false = still resident after the poll; omitted when unobserved.' },
              },
              required: ['agent', 'outcome'],
            },
          },
        },
        required: ['results'],
      },
      render: (_args, value) => TEXT(value.results.map((row) => {
        const where = row.session === undefined ? '' : ` (session ${row.session})`
        const detail = row.detail === undefined ? '' : `: ${row.detail}`
        return `${row.outcome} agent ${row.agent}${where}${detail}`
      }).join('\n')),
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) throw new Error('team_close requires a calling agent (exec.agent was undefined)')
      const service = registry()
      if (!service) throw new Error('workspaceRegistry service is unavailable in this composition; cannot close sessions')
      const { root, entries, archived, under } = await snapshot(caller, exec.signal)

      /* Phase 1: resolve, validate and archive each reference in input order.
         Phase 2 polls settlement once for the whole batch, so closing twelve
         members costs one poll budget instead of twelve sequential ones. */
      const plan = []
      const seen = new Set()
      for (const reference of args.agents) {
        if (exec.signal?.aborted) {
          plan.push({ agent: reference, outcome: 'cancelled', detail: 'call cancelled before this target was handled' })
          continue
        }
        try {
          const targetId = await subagents.resolveName(caller, reference, exec.signal)
          const entry = entries.find((row) => row.id === targetId && row.kind !== 'diagnostic')
          const name = entry?.path ?? reference
          if (seen.has(targetId)) {
            plan.push({ agent: name, session: targetId, outcome: 'duplicate', detail: 'already handled earlier in this call' })
            continue
          }
          seen.add(targetId)
          /* Self and root first: the root is not in its own descendant list, so
             an entry lookup would mislabel this as "no such member". */
          if (targetId === caller.id) {
            plan.push({ agent: reference, outcome: 'refused', detail: 'you cannot close yourself' })
            continue
          }
          if (targetId === root.id) {
            plan.push({ agent: reference, outcome: 'refused', detail: 'the tree root cannot be closed' })
            continue
          }
          if (!entries.some((row) => row.id === targetId)) {
            plan.push({ agent: reference, outcome: 'unknown', detail: 'no member of this tree has that name or session id' })
            continue
          }
          if (!under.has(targetId)) {
            plan.push({ agent: reference, outcome: 'refused', detail: 'not one of your descendants' })
            continue
          }
          if (archived.has(targetId)) {
            plan.push({ agent: name, session: targetId, outcome: 'already-closed' })
            continue
          }
          const stopped = runningNames(entries, agents, idsUnder(entries, root.id, targetId))
          await service.archiveSession(targetId, { stopActivity: true })
          archived.add(targetId)
          plan.push({ agent: name, session: targetId, outcome: 'closed', stopped })
        } catch (error) {
          plan.push({ agent: reference, outcome: 'failed', detail: error instanceof Error ? error.message : String(error) })
        }
      }

      const closing = plan.filter((row) => row.outcome === 'closed')
      const settledMap = await settleMany(agents, closing.map((row) => row.session), exec.signal)
      return plain({
        results: plan.map((row) => {
          if (row.outcome !== 'closed') return row
          const settled = settledMap.get(row.session)
          const notes = ['archived; stop requested']
          if (row.stopped.length > 0) notes.push(`stop requested for running descendants: ${row.stopped.join(', ')}`)
          if (settled === true) notes.push('settled')
          else if (settled === false) notes.push('still resident — slot may be retained (parked inbox input)')
          else if (settled === 'cancelled') notes.push('settlement not observed (call cancelled)')
          else notes.push('settlement not observed (agents registry unavailable)')
          return {
            agent: row.agent,
            session: row.session,
            outcome: 'closed',
            detail: notes.join('; '),
            settled: typeof settled === 'boolean' ? settled : undefined,
          }
        }),
      })
    },
  }

  const restore = {
    name: 'team_restore',
    description:
      'Reopen closed subagents so they can take steps again. With prompt the message is delivered after unarchiving; '
      + 'without it nothing starts. Own subtree only.',
    parameters: {
      type: 'object',
      properties: {
        agents: {
          type: 'array',
          items: { type: 'string' },
          description: 'Names or session ids.',
        },
        prompt: {
          type: 'string',
          description: 'Delivered after unarchiving.',
        },
      },
      required: ['agents'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                agent: { type: 'string' },
                session: { type: 'string' },
                outcome: {
                  type: 'string',
                  enum: ['restored', 'not-closed', 'duplicate', 'unknown', 'refused', 'cancelled', 'failed'],
                  description: 'restored = unarchived now; not-closed = was not archived; duplicate = repeated reference; unknown = no such member; refused = outside your subtree / self / not continuable; cancelled = call aborted; failed = error.',
                },
                detail: { type: 'string' },
              },
              required: ['agent', 'outcome'],
            },
          },
        },
        required: ['results'],
      },
      render: (_args, value) => TEXT(value.results.map((row) => {
        const where = row.session === undefined ? '' : ` (session ${row.session})`
        const detail = row.detail === undefined ? '' : `: ${row.detail}`
        return `${row.outcome} agent ${row.agent}${where}${detail}`
      }).join('\n')),
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) throw new Error('team_restore requires a calling agent (exec.agent was undefined)')
      const service = registry()
      if (!service) throw new Error('workspaceRegistry service is unavailable in this composition; cannot restore sessions')
      const { root, entries, archived, under } = await snapshot(caller, exec.signal)
      /* Local name on purpose: `results` is the process-local run cache here. */
      const rows = []
      const seen = new Set()
      const wantsPrompt = typeof args.prompt === 'string' && args.prompt.length > 0
      for (const reference of args.agents) {
        if (exec.signal?.aborted) {
          rows.push({ agent: reference, outcome: 'cancelled', detail: 'call cancelled before this target was handled' })
          continue
        }
        try {
          const targetId = await subagents.resolveName(caller, reference, exec.signal)
          const entry = entries.find((row) => row.id === targetId && row.kind !== 'diagnostic')
          const name = entry?.path ?? reference
          if (seen.has(targetId)) {
            rows.push({ agent: name, session: targetId, outcome: 'duplicate', detail: 'already handled earlier in this call' })
            continue
          }
          seen.add(targetId)
          if (targetId === caller.id) {
            rows.push({ agent: reference, outcome: 'refused', detail: 'you cannot restore yourself' })
            continue
          }
          if (targetId === root.id) {
            rows.push({ agent: reference, outcome: 'refused', detail: 'the tree root is not a member' })
            continue
          }
          if (!entries.some((row) => row.id === targetId)) {
            rows.push({ agent: reference, outcome: 'unknown', detail: 'no member of this tree has that name or session id' })
            continue
          }
          if (!under.has(targetId)) {
            rows.push({ agent: reference, outcome: 'refused', detail: 'not in your subtree' })
            continue
          }
          /* A one-shot/external child cannot be continued, and sendMessage has
             nothing to wake — restoring it with a prompt can only fail, so say
             so before touching the archive at all. */
          if (wantsPrompt && entry?.mode !== 'continuable') {
            rows.push({ agent: name, session: targetId, outcome: 'refused', detail: 'not continuable: restore without prompt' })
            continue
          }
          if (!archived.has(targetId)) {
            rows.push({ agent: name, session: targetId, outcome: 'not-closed' })
            continue
          }
          await service.unarchiveSession(targetId)
          archived.delete(targetId)
          /* The recorded result belongs to the run before the reopen. */
          results.delete(targetId)
          store?.saveNow(results)
          if (wantsPrompt) {
            try {
              await subagents.sendMessage(caller, targetId, TEXT(args.prompt), { signal: exec.signal })
              rows.push({ agent: name, session: targetId, outcome: 'restored', detail: 'restored; message accepted — a cold target resumes and occupies a slot' })
            } catch (deliveryError) {
              const why = deliveryError instanceof Error ? deliveryError.message : String(deliveryError)
              rows.push({ agent: name, session: targetId, outcome: 'restored', detail: `restored but message failed: ${why}` })
            }
          } else {
            rows.push({ agent: name, session: targetId, outcome: 'restored' })
          }
        } catch (error) {
          rows.push({ agent: reference, outcome: 'failed', detail: error instanceof Error ? error.message : String(error) })
        }
      }
      return plain({ results: rows })
    },
  }

  return [overview, close, restore]
}

/* ------------------------------------------------------------------ */
/* apply                                                               */
/* ------------------------------------------------------------------ */

/**
 * @param ctx - plugin context.
 * @param [config] - raw plugin config from the patch layer. `persistResults:
 *   false` keeps results in memory only. There is no declared `Config` schema
 *   on purpose: a schema needs `@deepseek-ai/schemastery`, and this plugin
 *   imports nothing from `@deepseek-ai/*` — the loader passes the raw config
 *   object through when no schema exists.
 */
export function apply(ctx, config) {
  const subagents = ctx.get('subagents')
  const tools = ctx.get('tools')
  /* Every tool calls rootOf + listDescendants + resolveName; a partial service
     would only fail later, inside a tool call. Stay idle instead. */
  const REQUIRED_SUBAGENT_METHODS = ['rootOf', 'listDescendants', 'resolveName']
  const capable = subagents && REQUIRED_SUBAGENT_METHODS.every((method) => typeof subagents[method] === 'function')
  if (!capable || !tools) {
    ctx.logger?.warn?.('[team-janitor] subagents/tools services unavailable or incomplete; plugin stays idle')
    return
  }
  /* Optional services: read with ctx.get + guards, so a composition without
     them still loads (status/settlement degrade, no hygiene nudge). */
  const agents = ctx.get('agents')

  const store = createResultStore({
    persist: config?.persistResults !== false,
    dir: defaultResultsDir(),
    warn: (message) => ctx.logger?.warn?.(`[team-janitor] ${message}`),
  })
  /* One read at activation: saved results answer "how did it end?" after a
     restart, while members the plugin has never seen stay `unknown`. */
  const results = store.load()

  /* Runs this process has seen begin (id -> startedAt), a bounded FIFO. It is
     the evidence behind `idle`: catalog rows carry no creation timestamp, so
     only an observed start can turn "no record" into "idle" instead of
     "unknown". */
  const started = new Map()
  const START_LIMIT = 1024

  const definitions = buildTools(ctx, results, started, store)

  /* Per-agent declaration: agent object -> ReadonlySet<toolName>. The key is
     the agent itself (the scope tool queries use); a disposed agent's entry is
     reclaimed with its WeakMap slot. Unscoped queries return every definition
     so restrict/tool-order/catalog can name the tools before any agent exists. */
  const ALL_NAMES = definitions.map((definition) => definition.name)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const sets = new WeakMap()
  const EMPTY = new Set()
  const SHOWN = new Set(ALL_NAMES)

  /* Pure read source: get/getAll never touch ctx.tools — the tool registry
     guards against inclusion cycles, and the visibility probe runs only in
     event callbacks. */
  const source = {
    get(name, scope) {
      if (scope !== undefined && sets.get(scope)?.has(name) !== true) return undefined
      return byName.get(name)
    },
    getAll(scope) {
      if (scope === undefined) return definitions
      const names = sets.get(scope)
      return names === undefined ? [] : definitions.filter((definition) => names.has(definition.name))
    },
  }
  ctx.effect(() => tools.include(source))

  /**
   * Whether `agent` may see the team_* tools: it owns its live subagent tree
   * root, or its own scope already sees a delegation tool (subagent,
   * subagent_fork, custom subagent_*). Same condition as before, now pushed on
   * lifecycle events instead of pulled on every step. Fail-closed: a probe
   * error hides the tools until a later event re-evaluates.
   */
  function evaluate(agent) {
    if (agent === undefined || typeof agent?.id !== 'string') return
    let show = false
    try {
      if (subagents.rootOf(agent)?.id === agent.id) show = true
    } catch {
      /* No live runtime owner yet: fall through to the tool-visibility probe. */
    }
    if (!show) {
      try {
        show = tools.getAll(agent).some((definition) => DELEGATION_TOOL.test(definition.name))
      } catch {
        show = false
      }
    }
    sets.set(agent, show ? SHOWN : EMPTY)
  }

  /** Re-evaluate every currently live agent (provider or registry changed). */
  function evaluateAll() {
    for (const agent of agents?.list?.() ?? []) evaluate(agent)
  }

  /**
   * Register one listener that can never throw into the dispatcher:
   * agent/created is serial, so a thrown listener would fail agent creation.
   */
  function listen(event, handler) {
    ctx.effect(() => ctx.on?.(event, (...args) => {
      try {
        handler(...args)
      } catch {
        /* Never break the dispatcher; the next event re-evaluates the set. */
      }
    }))
  }

  listen('agent/created', (payload) => evaluate(payload?.agent))
  listen('agent-preset/selected', (sessionId) => evaluate(agents?.get?.(sessionId)))
  listen('subagent/start', (info) => {
    if (!info || typeof info.id !== 'string') return
    /* The subagent is fully in the tree by now: re-evaluate its own set. */
    try {
      evaluate(agents?.get?.(info.id))
    } catch {
      /* evaluate is already guarded; keep recording the start regardless */
    }
    try {
      started.delete(info.id)
      started.set(info.id, Date.now())
      while (started.size > START_LIMIT) started.delete(started.keys().next().value)
    } catch {
      /* cache only; never break the dispatcher */
    }
  })
  listen('subagent/provider-added', evaluateAll)
  listen('subagent/provider-removed', evaluateAll)
  listen('tools/change', evaluateAll)

  /* Reload/hot-restart recovery: agents that are already alive get their set
     now; later changes arrive through the events above. */
  try {
    for (const agent of agents?.list?.() ?? []) evaluate(agent)
  } catch {
    /* agents registry unavailable: every agent stays hidden (fail-closed) */
  }

  /** Cache each member's run outcome when it settles, and mirror it to disk. */
  ctx.effect(() =>
    ctx.on?.('subagent/end', (info) => {
      try {
        if (!info || typeof info.id !== 'string') return
        const record = {
          stopReason: typeof info.stopReason === 'string' ? info.stopReason : 'unknown',
          endedAt: Date.now(),
          excerpt: excerptOf(info.lastAssistantMessage),
          runId: info.runId,
        }
        results.delete(info.id)
        results.set(info.id, record)
        trimResults(results)
        store.save(results)
      } catch {
        /* cache only; never break the dispatcher */
      }
    }),
  )

  /* A reload or shutdown must not lose the records still inside the write window. */
  ctx.effect(() => () => store.dispose(results))

  /* No agent/pre-step gate here: the built-in session gate rejects steps for
     agents whose own session is archived, and the subagent runtime's archive
     admission covers managed ancestors. */

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    let order = 60
    try {
      const delegated = systemPrompt.getSectionOrder?.('TOOL_SUBAGENT')
      if (typeof delegated === 'number') order = delegated
    } catch {
      /* keep fallback order */
    }
    ctx.effect(() =>
      systemPrompt.section({
        name: 'tool:team-janitor',
        order,
        interpolate: false,
        text: (context) => {
          /* Scoped section: only `context.scope` (the viewing agent object) is
             read, a field every assembly path carries, so a request-time
             refresh and a model step agree. `tools.get(name, scope)` reflects
             registration, preset restrict and the per-agent set, so the
             sentence only advertises tools this scope can actually call. */
          const scope = context?.scope
          if (scope === undefined) return ''
          const visible = definitions.filter((definition) => {
            try {
              return tools.get(definition.name, scope) === definition
            } catch {
              return false
            }
          })
          if (visible.length === 0) return ''
          /* Sentence assembled from the tools that are actually visible, so a
             restricted tool set does not advertise tools the model cannot call. */
          const has = (toolName) => visible.some((definition) => definition.name === toolName)
          const parts = ['Team hygiene: close subagents you are done with']
          if (has('team_close')) parts.push('via team_close({ agents: ["<name>"] })')
          let sentence = parts.join(' ')
          if (has('team_restore')) sentence += '; closed members refuse new steps until team_restore'
          if (has('team_overview')) sentence += '; team_overview shows each member\'s outcome and last words'
          return `${sentence}.`
        },
      }),
    )
  }
}
