#!/usr/bin/env node
/**
 * Zero-dependency smoke test for @xian-yu-zhao/dsh-team-janitor 3.0.0.
 *
 * Runs the Host half against a fake Cordis context (fake `subagents`, `agents`,
 * `workspaceRegistry`, `tools`, `systemPrompt`) that models the DSH
 * 0.3.0-rc.2-host contracts: tools are contributed through `tools.include`
 * with an AgentToolRegistry-style `{ get, getAll }` source, visibility is
 * event-driven, the hygiene nudge is a `systemPrompt.section`, and
 * idle/unknown comes from `subagent/start` (never `createdAt`).
 *
 * Asserts the observable contract: contribution once, per-agent visibility,
 * result-view projection of each stop reason, the started-set bounds,
 * subtree-scoped close/restore, the section text, the model-facing
 * declaration budget, the durable store, and the packaging invariants
 * (no @deepseek-ai imports, pure Host manifest, model-facing budget).
 *
 * Usage: node test/smoke.mjs   (npm test)
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')

/* Every case gets its own DSH_HOME under the OS temp directory: the real
   ~/.dsh/team-janitor/results.json is never touched, and one case cannot leak a
   persisted record into another. */
const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'dsh-janitor-test-'))
let homeSeq = 0

/** Where the plugin will keep its results file for a given DSH home. */
function resultsFileFor(home) {
  return join(home, 'team-janitor', 'results.json')
}

/**
 * Activate the plugin the way the host does — `apply(ctx, config)` — with
 * DSH_HOME pointed at a throwaway directory, or at an explicit `dshHome` when
 * one case has to share storage across two plugin instances (a simulated
 * restart).
 */
function startPlugin(harness, { config, dshHome } = {}) {
  const home = dshHome ?? join(TEMP_ROOT, `home-${homeSeq += 1}`)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    apply(harness.ctx, config)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  harness.dshHome = home
  harness.resultsFile = resultsFileFor(home)
  return harness
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

let checks = 0
let failures = 0

function ok(condition, label, detail) {
  checks += 1
  if (condition) return
  failures += 1
  const suffix = detail === undefined ? '' : `\n    ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
  console.error(`✗ ${label}${suffix}`)
}

function eq(actual, expected, label) {
  ok(Object.is(actual, expected), label, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

/** Runs `run` and returns the thrown message, or undefined when it did not throw. */
function errorOf(run) {
  try {
    run()
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** Walks a value and returns the first path that would break lossless JSON. */
function jsonProblem(value, path = '$') {
  if (value === undefined) return `${path} is undefined`
  if (typeof value === 'function') return `${path} is a function`
  if (value === null) return undefined
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') return undefined
  if (type !== 'object') return `${path} has type ${type}`
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const bad = jsonProblem(value[i], `${path}[${i}]`)
      if (bad) return bad
    }
    return undefined
  }
  for (const [key, item] of Object.entries(value)) {
    const bad = jsonProblem(item, `${path}.${key}`)
    if (bad) return bad
  }
  return undefined
}

function assertJsonLossless(value, label) {
  const bad = jsonProblem(value)
  ok(bad === undefined, `${label} stays lossless JSON`, bad)
  try {
    JSON.parse(JSON.stringify(value))
  } catch (error) {
    ok(false, `${label} JSON round-trips`, error instanceof Error ? error.message : String(error))
  }
}

/** Rendered text of one tool result (the only thing the model actually reads). */
function rendered(definition, value) {
  return definition.output.render({}, value).map((block) => block.text).join('\n')
}

/* ------------------------------------------------------------------ */
/* fake Host context                                                   */
/* ------------------------------------------------------------------ */

const ROOT_ID = 's-root'
const ROOT = { id: ROOT_ID, name: 'lead' }
const CALLER = { id: 's-a1' }
/** A member whose preset keeps the delegation tool. */
const DELEGATING = { id: 's-a3' }
/** A plain child: no delegation tool in its scope and no runtime ownership. */
const PLAIN = { id: 's-a8' }

const EXPECTED_TOOLS = ['team_close', 'team_overview', 'team_restore']
const ALL_TEAM = [...EXPECTED_TOOLS].sort()

/** The live agent objects the fake knows by id; the same objects are used as
    scope keys and as event payloads, mirroring `agents.get` returning the
    instance that later becomes the scope. */
const BASE_AGENTS = new Map([
  [ROOT_ID, ROOT],
  [CALLER.id, CALLER],
  [DELEGATING.id, DELEGATING],
  [PLAIN.id, PLAIN],
])

/**
 * Catalog rows. `createdAt` is deliberately absent: 0.3 strips it from
 * listDescendants, so idle/unknown must come from observed `subagent/start`
 * events instead.
 */
function makeEntries() {
  return [
    { id: 's-a1', parentId: ROOT_ID, kind: 'child', mode: 'continuable', path: 'a-1', label: 'auditor', activity: 'inactive' },
    { id: 's-a2', parentId: 's-a1', kind: 'child', mode: 'continuable', path: 'a-1/b-1', activity: 'running' },
    { id: 's-a3', parentId: ROOT_ID, kind: 'child', mode: 'continuable', path: 'a-3', activity: 'inactive' },
    { id: 's-a5', parentId: 's-a1', kind: 'child', mode: 'continuable', path: 'a-1/e-1', activity: 'inactive' },
    { id: 's-a6', parentId: 's-a1', kind: 'child', mode: 'oneshot', path: 'a-1/c-1', activity: 'inactive' },
    { id: 's-a7', parentId: 's-a1', kind: 'child', mode: 'continuable', path: 'a-1/f-1', activity: 'inactive' },
    { id: 's-a8', parentId: 's-a1', kind: 'child', mode: 'continuable', path: 'a-1/g-1', activity: 'inactive' },
    { id: 's-a9', parentId: 's-a1', kind: 'child', mode: 'continuable', path: 'a-1/h-1', activity: 'inactive' },
    { id: 's-a10', parentId: 's-a1', kind: 'child', mode: 'continuable', path: 'a-1/i-1', activity: 'inactive' },
    { id: 's-d1', parentId: 's-a1', kind: 'diagnostic', path: 'a-1/diag', reason: 'session unavailable' },
  ]
}

/**
 * @param {object} [options]
 * @param {Record<string, {status?: string}>} [options.agents] live agents before archiving
 * @param {string[]} [options.archived] sessions already archived at start
 * @param {boolean} [options.keepResident] archiving leaves the member in the registry
 * @param {boolean} [options.withoutAgents] omit the agents service entirely
 * @param {string[]} [options.delegating] agent ids whose scope sees the delegation tool
 * @param {Record<string, string[]>} [options.deny] per-agent preset restriction (denied names)
 * @param {number} [options.sectionOrder] value `getSectionOrder` reports
 * @param {boolean} [options.probeThrows] the delegation probe (`tools.getAll(scope)`) throws
 */
function makeContext({
  agents = {},
  archived = [],
  keepResident = false,
  withoutAgents = false,
  delegating = [ROOT_ID, CALLER.id, DELEGATING.id],
  deny = {},
  sectionOrder = 70,
  probeThrows = false,
} = {}) {
  const entries = makeEntries()
  const agentMap = new Map()
  for (const [id, spec] of Object.entries(agents)) {
    const shared = BASE_AGENTS.get(id)
    const agent = shared ?? { id }
    agent.status = spec?.status ?? 'idle'
    agentMap.set(id, agent)
  }
  const archivedIds = new Set(archived)
  const archiveCalls = []
  const unarchiveCalls = []
  const messages = []
  const sections = []
  const sectionOrderCalls = []
  const handlers = new Map()
  const sources = []
  const registerCalls = []
  const warnings = []
  const sourceViolations = []
  const delegatingIds = new Set(delegating)
  const denied = new Map(Object.entries(deny).map(([id, names]) => [id, new Set(names)]))
  const flags = { probeThrows }
  let includeCalls = 0
  let sourceDepth = 0
  let toolReads = 0

  const subagents = {
    /* Mirrors the real service: only the live tree root resolves to itself. */
    rootOf: (caller) => {
      if (caller === undefined || typeof caller.id !== 'string') throw new Error('rootOf requires an agent')
      if (caller.id === ROOT_ID) return ROOT
      if (entries.some((entry) => entry.id === caller.id)) return ROOT
      throw new Error('agent has no active runtime owner')
    },
    listDescendants: async () => entries,
    resolveName: async (_caller, reference) => {
      /* Mirrors the real service: the tree root is reachable by its name. */
      if (reference === 'lead' || reference === ROOT_ID) return ROOT_ID
      const byPath = entries.find((entry) => entry.path === reference || entry.id === reference)
      /* Mirrors the real service: an unmatched single token is returned as-is. */
      return byPath ? byPath.id : reference
    },
    sendMessage: async (_caller, targetId, content) => {
      messages.push({ targetId, content })
    },
  }

  const agentsService = {
    get: (id) => agentMap.get(id),
    list: () => [...agentMap.values()],
  }

  const workspaceRegistry = {
    archivedSessionIds: archivedIds,
    archiveSession: async (id, options) => {
      archiveCalls.push({ id, options })
      archivedIds.add(id)
      if (!keepResident) agentMap.delete(id)
    },
    unarchiveSession: async (id) => {
      unarchiveCalls.push(id)
      archivedIds.delete(id)
    },
  }

  /** Synthetic built-in delegation tools visible to a scope. */
  function delegationEntries(scope) {
    if (scope === undefined) return [{ name: 'subagent' }]
    const id = scope && typeof scope === 'object' ? scope.id : undefined
    return id !== undefined && delegatingIds.has(id) ? [{ name: 'subagent' }] : []
  }

  /**
   * Tools service fake. Deliberately has NO `definitions` member: the old
   * `tools.definitions(agent)` probe must not be used any more. `register` is
   * kept only to record calls (the plugin must contribute via `include`).
   * Entering the service from inside a source query throws, like the real
   * inclusion-cycle guard.
   */
  const toolService = {
    include: (source) => {
      includeCalls += 1
      sources.push(source)
      return () => {
        const index = sources.indexOf(source)
        if (index >= 0) sources.splice(index, 1)
      }
    },
    register: (definition, options = {}) => {
      registerCalls.push({ definition, options })
      return () => {}
    },
    get: (toolName, scope) => {
      if (sourceDepth > 0) {
        sourceViolations.push(`get:${toolName}`)
        throw new Error('inclusion cycle: tools queried from inside a source')
      }
      toolReads += 1
      if (scope !== undefined && flags.probeThrows) throw new Error('tools probe failed')
      if (scope !== undefined) {
        const denySet = denied.get(scope?.id)
        if (denySet?.has(toolName)) return undefined
      }
      for (const source of sources) {
        let definition
        sourceDepth += 1
        try {
          definition = source.get(toolName, scope)
        } finally {
          sourceDepth -= 1
        }
        if (definition !== undefined) return definition
      }
      if (delegationEntries(scope).some((item) => item.name === toolName)) return { name: 'subagent' }
      return undefined
    },
    getAll: (scope) => {
      if (sourceDepth > 0) {
        sourceViolations.push('getAll')
        throw new Error('inclusion cycle: tools queried from inside a source')
      }
      toolReads += 1
      if (scope !== undefined && flags.probeThrows) throw new Error('tools probe failed')
      const visible = []
      for (const source of sources) {
        let definitions
        sourceDepth += 1
        try {
          definitions = source.getAll(scope)
        } finally {
          sourceDepth -= 1
        }
        if (Array.isArray(definitions)) visible.push(...definitions)
      }
      visible.push(...delegationEntries(scope))
      if (scope === undefined) return visible
      const denySet = denied.get(scope?.id)
      return denySet === undefined ? visible : visible.filter((item) => !denySet.has(item.name))
    },
  }

  /* 0.3 exposes `section`/`getSectionOrder`; the old `context`/`getContextOrder`
     are deliberately absent. The Proxy records any read so the test can prove
     the plugin never touches them. */
  const legacyAccess = []
  const systemPromptTarget = {
    section: (spec) => {
      sections.push(spec)
      return () => {
        const index = sections.indexOf(spec)
        if (index >= 0) sections.splice(index, 1)
      }
    },
    getSectionOrder: (sectionName) => {
      sectionOrderCalls.push(sectionName)
      return sectionOrder
    },
  }
  const systemPrompt = new Proxy(systemPromptTarget, {
    get(target, property, receiver) {
      if (property === 'context' || property === 'getContextOrder') {
        legacyAccess.push(String(property))
        return undefined
      }
      return Reflect.get(target, property, receiver)
    },
  })

  const services = {
    subagents,
    workspaceRegistry,
    tools: toolService,
    systemPrompt,
  }
  if (!withoutAgents) services.agents = agentsService

  const ctx = {
    get: (serviceName) => services[serviceName],
    effect: (run) => {
      const dispose = run()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    /* Multiple listeners per event are tolerated, like Cordis. */
    on: (event, handler) => {
      const listeners = handlers.get(event) ?? []
      listeners.push(handler)
      handlers.set(event, listeners)
      return () => {
        const current = handlers.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    logger: { warn: (message) => warnings.push(String(message)) },
  }

  const emit = (event, ...args) => {
    for (const handler of handlers.get(event) ?? []) handler(...args)
  }

  return {
    ctx,
    tools: toolService,
    systemPrompt,
    handlers,
    sections,
    sectionOrderCalls,
    legacyAccess,
    archiveCalls,
    unarchiveCalls,
    messages,
    warnings,
    archivedIds,
    agentMap,
    entries,
    delegating: delegatingIds,
    denied,
    flags,
    sources,
    registerCalls,
    sourceViolations,
    sectionOrderValue: sectionOrder,
    get includeCalls() { return includeCalls },
    get toolReads() { return toolReads },
    emit,
  }
}

const exec = (signal) => ({ agent: CALLER, signal })

/** Team tool names a scope currently sees through the fake registry. */
function teamNames(harness, scope) {
  return harness.tools.getAll(scope)
    .map((definition) => definition.name)
    .filter((toolName) => EXPECTED_TOOLS.includes(toolName))
    .sort()
}

/** Same view read straight from the plugin's source (safe while the probe throws). */
function sourceTeamNames(harness, scope) {
  const source = harness.sources[0]
  return (source?.getAll(scope) ?? [])
    .map((definition) => definition.name)
    .filter((toolName) => EXPECTED_TOOLS.includes(toolName))
    .sort()
}

function seesAll(harness, scope) {
  return JSON.stringify(teamNames(harness, scope)) === JSON.stringify(ALL_TEAM)
}

/* ------------------------------------------------------------------ */
/* 1. registration (tools.include source)                              */
/* ------------------------------------------------------------------ */

eq(name, 'team-janitor', 'plugin name')
ok(Array.isArray(inject) && inject.includes('tools'), 'inject lists the tools service')

const harness = makeContext({
  agents: {
    's-root': { status: 'idle' },
    's-a1': { status: 'idle' },
    's-a2': { status: 'running' },
    's-a3': { status: 'idle' },
  },
  archived: ['s-a5'],
})
startPlugin(harness)

eq(harness.includeCalls, 1, 'contributes its tools via tools.include exactly once')
eq(harness.registerCalls.filter((call) => EXPECTED_TOOLS.includes(call.definition?.name)).length, 0,
  'no team tool is registered through tools.register (the when mechanism is gone)')
const mainSource = harness.sources[0]
ok(mainSource !== undefined && typeof mainSource.get === 'function', 'the included source exposes get')
ok(mainSource !== undefined && typeof mainSource.getAll === 'function', 'the included source exposes getAll')
const mainDefinitions = mainSource?.getAll()
ok(Array.isArray(mainDefinitions), 'the unscoped source view is an array')
eq(mainDefinitions?.length, EXPECTED_TOOLS.length, 'the unscoped source view exposes exactly the three team tools')
for (const toolName of EXPECTED_TOOLS) {
  ok(mainDefinitions?.some((definition) => definition.name === toolName), `the unscoped source view includes ${toolName}`)
}
ok(!mainDefinitions?.some((definition) => definition.name === 'team_sweep'), 'team_sweep is gone (2.x)')
const byName = new Map((mainDefinitions ?? []).map((definition) => [definition.name, definition]))
const overviewTool = byName.get('team_overview')
const closeTool = byName.get('team_close')
const restoreTool = byName.get('team_restore')

for (const role of ['overview', 'close', 'restore']) {
  const definition = byName.get(`team_${role}`)
  if (!definition) continue
  ok(typeof definition.execute === 'function', `team_${role} has execute`)
  ok(definition.parameters?.type === 'object', `team_${role} declares an object parameter schema`)
  ok(typeof definition.output?.render === 'function', `team_${role} declares a render`)
  ok(typeof definition.output?.schema === 'object', `team_${role} declares an output schema`)
  ok(definition.isConcurrencySafe === undefined || typeof definition.isConcurrencySafe === 'function',
    `team_${role} isConcurrencySafe, when declared, is a function`)
  eq(definition.when, undefined, `team_${role} carries no when gate any more`)
  ok(!/sweep/i.test(definition.description), `team_${role} description does not advertise a sweep`)
}
eq(closeTool?.isConcurrencySafe?.(), undefined, 'team_close is not marked concurrency-safe')
eq(overviewTool?.isConcurrencySafe?.(), true, 'team_overview keeps its read-only concurrency safety')
ok(closeTool?.parameters?.required?.includes('agents'), 'team_close requires agents')
ok(restoreTool?.parameters?.required?.includes('agents'), 'team_restore requires agents')

/* Source reads are pure: no re-entry into the tools service (inclusion-cycle
   guard), and the unscoped get resolves the very same definitions. */
ok(mainSource?.get('team_overview') === overviewTool, 'the unscoped source get returns the same definition object')
const readsBeforeSource = harness.toolReads
const directAll = mainSource?.getAll()
const directOne = mainSource?.get('team_close')
eq(harness.toolReads, readsBeforeSource, 'source.getAll/get never re-enter the tools service')
eq(harness.sourceViolations.length, 0, 'source queries do not trip the inclusion-cycle guard')
ok(directAll?.length === EXPECTED_TOOLS.length && directOne === closeTool, 'direct source reads answer without the tools service')

/* The hygiene nudge is a section; the old context API is not used. */
eq(harness.sections.length, 1, 'registers one system-prompt section')
ok(!('context' in harness.systemPrompt), 'the old systemPrompt.context API is not present on 0.3')
ok(!('getContextOrder' in harness.systemPrompt), 'the old systemPrompt.getContextOrder API is not present on 0.3')
eq(harness.legacyAccess.length, 0, 'the Host never touches systemPrompt.context/getContextOrder', harness.legacyAccess)
for (const event of ['agent/created', 'agent-preset/selected', 'subagent/start',
  'subagent/provider-added', 'subagent/provider-removed', 'tools/change', 'subagent/end']) {
  ok((harness.handlers.get(event) ?? []).length >= 1, `listens to ${event}`)
}

/* ------------------------------------------------------------------ */
/* 2. include visibility: events populate per-agent sets               */
/* ------------------------------------------------------------------ */

const gate = makeContext({
  agents: {
    's-root': { status: 'idle' },
    's-a1': { status: 'idle' },
    's-a2': { status: 'idle' },
    's-a3': { status: 'idle' },
  },
  delegating: [ROOT_ID, 's-a1', 's-a3'],
})
startPlugin(gate)
const gateA1 = gate.agentMap.get('s-a1')
const gateA3 = gate.agentMap.get('s-a3')
const gateA2 = gate.agentMap.get('s-a2')

/* Load-time scan of agents.list(). */
ok(seesAll(gate, ROOT), 'load-time scan: the tree root sees all three tools')
ok(seesAll(gate, gateA1), 'load-time scan: a delegating member sees all three tools')
ok(seesAll(gate, gateA3), 'load-time scan: a delegating sibling sees all three tools')
eq(teamNames(gate, gateA2).length, 0, 'load-time scan: a resident non-root member without delegation sees none')
eq(teamNames(gate, PLAIN).length, 0, 'a plain child outside the scan sees none by default (fail-closed)')
eq(teamNames(gate, { id: 's-zzz' }).length, 0, 'an unknown agent scope sees none')
for (const toolName of EXPECTED_TOOLS) {
  eq(gate.tools.get(toolName, PLAIN), undefined, `${toolName} is not visible to a plain child`)
}

/* agent/created evaluates the payload agent; the root keeps the tools even
   without a delegation tool, a delegating agent sees them through the probe. */
gate.emit('agent/created', { agent: gateA1 })
ok(seesAll(gate, gateA1), 'agent/created: a delegating member keeps the tools')
gate.delegating.delete('s-a1')
gate.emit('agent/created', { agent: gateA1 })
eq(teamNames(gate, gateA1).length, 0, 'agent/created: an agent with no delegation tool is hidden')
gate.delegating.add('s-a1')

const lateAgent = { id: 's-late' }
gate.delegating.add(lateAgent.id)
gate.emit('agent/created', { agent: lateAgent })
ok(seesAll(gate, lateAgent), 'agent/created: an agent whose scope shows a delegation tool sees the tools (no runtime owner needed)')
gate.delegating.delete(lateAgent.id)
gate.emit('agent/created', { agent: lateAgent })
eq(teamNames(gate, lateAgent).length, 0, 'agent/created: removing the delegation tool hides them again')
gate.emit('agent/created', { agent: PLAIN })
eq(teamNames(gate, PLAIN).length, 0, 'agent/created: a plain child gets no tools')

/* agent-preset/selected flips the set for agents.get(sessionId). */
gate.delegating.delete('s-a3')
gate.emit('agent-preset/selected', 's-a3', 'plain-preset')
eq(teamNames(gate, DELEGATING).length, 0, 'agent-preset/selected: a preset without delegation hides the tools')
gate.delegating.add('s-a3')
gate.emit('agent-preset/selected', 's-a3', 'delegating-preset')
ok(seesAll(gate, DELEGATING), 'agent-preset/selected: a preset with delegation shows them again')

/* provider mount/unmount re-evaluates every live agent. */
gate.delegating.delete('s-a1')
gate.emit('subagent/provider-removed', { provider: 'fake' })
eq(teamNames(gate, CALLER).length, 0, 'subagent/provider-removed re-evaluates every live agent (hidden)')
gate.delegating.add('s-a1')
gate.emit('subagent/provider-added', { provider: 'fake' })
ok(seesAll(gate, CALLER), 'subagent/provider-added re-evaluates every live agent (visible)')

/* tools/change re-evaluates when the root registry changes. */
gate.delegating.delete('s-a1')
gate.emit('tools/change', {})
eq(teamNames(gate, CALLER).length, 0, 'tools/change re-evaluates the root registry (hidden)')
gate.delegating.add('s-a1')
gate.emit('tools/change', {})
ok(seesAll(gate, CALLER), 'tools/change re-evaluates the root registry (visible)')

/* The root branch is independent of the delegation probe. */
gate.delegating.delete(ROOT_ID)
gate.emit('tools/change', {})
ok(seesAll(gate, ROOT), 'the tree root keeps the tools even when its scope shows no delegation tool')
gate.delegating.add(ROOT_ID)
gate.emit('tools/change', {})
ok(seesAll(gate, ROOT), 'the tree root keeps the tools when the delegation tool is back')

/* A throwing probe is fail-closed; the root still short-circuits it. */
gate.flags.probeThrows = true
gate.emit('tools/change', {})
eq(sourceTeamNames(gate, CALLER).length, 0, 'a throwing delegation probe hides the tools (fail-closed)')
eq(sourceTeamNames(gate, DELEGATING).length, 0, 'a throwing probe hides every non-root agent')
eq(sourceTeamNames(gate, ROOT).length, EXPECTED_TOOLS.length, 'the root keeps the tools while the probe throws')
const orphan = { id: 's-orphan' }
ok(errorOf(() => gate.emit('agent/created', { agent: orphan })) === undefined,
  'agent/created never throws when both rootOf and the probe throw')
gate.flags.probeThrows = false
gate.emit('tools/change', {})
ok(seesAll(gate, CALLER), 'the next event heals visibility after the probe recovers')
ok(seesAll(gate, DELEGATING), 'every previously hidden delegating agent heals')

/* Visibility listeners never throw on malformed or ownerless payloads. */
ok(errorOf(() => gate.emit('agent/created', {})) === undefined, 'agent/created tolerates an empty payload')
ok(errorOf(() => gate.emit('agent/created', null)) === undefined, 'agent/created tolerates a null payload')
ok(errorOf(() => gate.emit('agent/created', { agent: null })) === undefined, 'agent/created tolerates a null agent')
ok(errorOf(() => gate.emit('agent/created', { agent: { id: 42 } })) === undefined, 'agent/created tolerates an invalid agent id')
ok(errorOf(() => gate.emit('agent-preset/selected', 's-missing', 'preset')) === undefined,
  'agent-preset/selected tolerates an unknown session')
ok(errorOf(() => gate.emit('subagent/start', {})) === undefined, 'subagent/start tolerates an empty payload')
ok(errorOf(() => gate.emit('subagent/start', null)) === undefined, 'subagent/start tolerates a null payload')
ok(errorOf(() => gate.emit('subagent/provider-added', {})) === undefined, 'subagent/provider-added never throws')
ok(errorOf(() => gate.emit('subagent/provider-removed', {})) === undefined, 'subagent/provider-removed never throws')
ok(errorOf(() => gate.emit('tools/change', {})) === undefined, 'tools/change never throws')

/* ------------------------------------------------------------------ */
/* 3. result cache + status projection                                 */
/* ------------------------------------------------------------------ */

const onEndLabel = (payload) => `subagent/end(${JSON.stringify(payload)})`
const emitEnd = (target, payload) => {
  const error = errorOf(() => target.emit('subagent/end', payload))
  ok(error === undefined, `${onEndLabel(payload)} never throws`, error)
}

/* s-a9 and s-a5 were observed starting: no result yet for one, a result for
   the other. s-a8 is never seen starting. */
harness.emit('subagent/start', { id: 's-a9', runId: 'run-6' })
harness.emit('subagent/start', { id: 's-a5', runId: 'run-4' })

/* Each known stop reason, plus one backend-specific variant. */
emitEnd(harness, { id: 's-a1', runId: 'run-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'scan finished, 3 files changed' }] })
emitEnd(harness, { id: 's-a2', runId: 'run-2', stopReason: 'error', lastAssistantMessage: [{ type: 'text', text: 'compile failed' }] })
emitEnd(harness, { id: 's-a3', runId: 'run-3', stopReason: 'refusal', lastAssistantMessage: [{ type: 'text', text: 'declined: out of scope' }] })
emitEnd(harness, { id: 's-a5', runId: 'run-4', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'old run' }] })
emitEnd(harness, { id: 's-a7', runId: 'run-5', stopReason: 'aborted' })
emitEnd(harness, { id: 's-a10', runId: 'run-6', stopReason: 'max-tokens', lastAssistantMessage: [{ type: 'text', text: 'cut off' }] })
/* s-a9 has no result (seen starting -> idle); s-a8 has no result and was never
   seen starting (unknown). */
emitEnd(harness, {})
emitEnd(harness, { id: 42 })

const overview = await overviewTool.execute({}, exec())
assertJsonLossless(overview, 'team_overview')
eq(overview.root, ROOT_ID, 'team_overview reports the tree root')
const rowByName = new Map(overview.rows.map((row) => [row.name, row]))
eq(rowByName.get('lead')?.status, 'idle', 'the root row has no subagent result to report')
eq(rowByName.get('a-1')?.status, 'done', 'completed projects to done')
eq(rowByName.get('a-1/b-1')?.status, 'running', 'a live running turn wins over the cached result')
eq(rowByName.get('a-3')?.status, 'refused', 'refusal projects to refused')
eq(rowByName.get('a-1/e-1')?.status, 'closed', 'an archived member reports closed')
eq(rowByName.get('a-1/e-1')?.stopReason, 'completed', 'an archived member still carries its last result')
eq(rowByName.get('a-1/f-1')?.status, 'aborted', 'aborted projects to aborted')
eq(rowByName.get('a-1/i-1')?.status, 'failed', 'max-tokens projects to failed')
eq(rowByName.get('a-1/i-1')?.stopReason, 'max-tokens', 'the raw stop reason is preserved')
eq(rowByName.get('a-1/h-1')?.status, 'idle', 'a member seen starting with no result projects to idle')
eq(rowByName.get('a-1/h-1')?.stopReason, undefined, 'idle carries no invented stop reason')
eq(rowByName.get('a-1/g-1')?.status, 'unknown', 'a member never seen starting and with no cached result is unknown, not idle')
eq(rowByName.get('a-1/g-1')?.stopReason, undefined, 'unknown carries no invented stop reason')
eq(rowByName.get('a-1/f-1')?.last, undefined, 'a run without last words has no excerpt')
ok(rowByName.get('a-1')?.last === 'scan finished, 3 files changed', 'last words come from subagent/end')
ok(rowByName.get('a-1/b-1')?.last === undefined, 'running members hide the previous run\'s words')
ok(rowByName.get('a-1/e-1')?.last === 'old run', 'closed members still show their last words')
ok(rowByName.has('a-1/diag'), 'diagnostic entries surface as rows')
eq(rowByName.get('a-1/diag')?.status, 'session unavailable', 'a diagnostic row reports its own reason')
ok(!rowByName.has('a-1/c-1'), 'one-shot children are not roster rows')
ok(rowByName.get('a-1/h-1') !== undefined, 'a member seen starting is still listed')

const text = rendered(overviewTool, overview)
ok(text.includes('a-1 [done]'), 'rendered rows use the result vocabulary')
ok(text.includes('result: done'), 'closed rows render the last result')
ok(text.includes('[failed: max-tokens]'), 'a non-canonical reason is rendered next to the status')
ok(text.includes('a-1/h-1 [idle]'), 'an idle row renders with its status')
ok(text.includes('a-1/g-1 [unknown]'), 'an unknown row renders with its status')
ok(text.includes('last: “scan finished, 3 files changed”'), 'rendered rows carry last words')

/* A variant stop reason nobody has seen yet must project to `unknown`. */
const variantHarness = makeContext({ agents: { 's-a2': { status: 'idle' } } })
startPlugin(variantHarness)
variantHarness.emit('subagent/end', { id: 's-a2', stopReason: 'transport-broke' })
const variant = await variantHarness.tools.get('team_overview').execute({}, exec())
const variantRow = variant.rows.find((row) => row.name === 'a-1/b-1')
eq(variantRow?.status, 'unknown', 'an unseen stop reason projects to unknown')
eq(variantRow?.stopReason, 'transport-broke', 'the unseen reason is kept verbatim')
ok(rendered(variantHarness.tools.get('team_overview'), variant).includes('[unknown: transport-broke]'),
  'an unknown status renders its raw reason')

/* Without the agents service, the catalog's `activity` is the only evidence. */
const noAgents = makeContext({ withoutAgents: true, archived: ['s-a5'] })
startPlugin(noAgents)
const degraded = await noAgents.tools.get('team_overview').execute({}, exec())
const degradedRows = new Map(degraded.rows.map((row) => [row.name, row]))
eq(degradedRows.get('a-1/b-1')?.status, 'running', 'without agents the catalog activity decides running')
eq(degradedRows.get('a-1/e-1')?.status, 'closed', 'archived still wins without the agents service')
ok(errorOf(() => noAgents.emit('agent/created', { agent: ROOT })) === undefined,
  'agent/created never throws when the agents service is absent')

/* lastWords:false keeps the roster but drops the words. */
const compact = await overviewTool.execute({ lastWords: false }, exec())
assertJsonLossless(compact, 'team_overview(lastWords:false)')
ok(compact.rows.every((row) => row.last === undefined), 'lastWords:false drops last words')
eq(compact.rows.length, overview.rows.length, 'lastWords:false keeps the same rows')
eq(compact.rows.find((row) => row.name === 'a-1')?.status, 'done', 'lastWords:false keeps the status')

/* The started set is bounded (1024) and repeated starts count once. */
const startedHarness = makeContext({ agents: {} })
startPlugin(startedHarness)
startedHarness.emit('subagent/start', { id: 's-a9', runId: 'run-cap-1' })
startedHarness.emit('subagent/start', { id: 's-a9', runId: 'run-cap-2' })
for (let index = 0; index < 1023; index += 1) {
  startedHarness.emit('subagent/start', { id: `s-start-${index}`, runId: `run-start-${index}` })
}
const beforeEvict = await startedHarness.tools.get('team_overview').execute({}, exec())
const beforeEvictRows = new Map(beforeEvict.rows.map((row) => [row.name, row]))
eq(beforeEvictRows.get('a-1/h-1')?.status, 'idle',
  'a repeated start counts once: the id is still inside the 1024-entry window')
eq(beforeEvictRows.get('a-1/g-1')?.status, 'unknown', 'a member that never started stays unknown')
startedHarness.emit('subagent/start', { id: 's-start-extra', runId: 'run-start-extra' })
const afterEvict = await startedHarness.tools.get('team_overview').execute({}, exec())
const afterEvictRows = new Map(afterEvict.rows.map((row) => [row.name, row]))
eq(afterEvictRows.get('a-1/h-1')?.status, 'unknown', 'the 1025th distinct start evicts the oldest started id')

/* ------------------------------------------------------------------ */
/* 4. closable scope and ordering                                      */
/* ------------------------------------------------------------------ */

ok(!overview.closable.includes('a-3'), 'siblings are excluded from closable')
ok(!overview.closable.includes('a-1'), 'the caller is excluded from closable')
ok(!overview.closable.includes('a-1/e-1'), 'closed members are excluded from closable')
ok(overview.closable.includes('a-1/b-1') === false, 'a running member is not offered as closable')
ok(overview.closable.includes('a-1/f-1'), 'own descendants are closable')
ok(overview.closable.includes('a-1/h-1'), 'an idle descendant is offered as closable')
const firstRecorded = overview.closable.findIndex((rowName) => rowName === 'a-1/f-1')
const firstUnobserved = overview.closable.findIndex((rowName) => rowName === 'a-1/g-1')
ok(firstRecorded >= 0 && firstUnobserved >= 0 && firstRecorded < firstUnobserved,
  'members with a recorded outcome sort before unobserved ones')

/* ------------------------------------------------------------------ */
/* 5. team_close                                                       */
/* ------------------------------------------------------------------ */

const closedOne = await closeTool.execute({ agents: ['a-1/f-1'] }, exec())
assertJsonLossless(closedOne, 'team_close')
eq(closedOne.results.length, 1, 'team_close returns one row per reference')
eq(closedOne.results[0].outcome, 'closed', 'closing a descendant succeeds')
eq(closedOne.results[0].settled, true, 'settlement is observed as released')
ok(/archived/.test(closedOne.results[0].detail ?? ''), 'detail mentions archiving')
eq(harness.archiveCalls.at(-1)?.options?.stopActivity, true, 'archiving stops activity')
ok(harness.archivedIds.has('s-a7'), 'archived set now contains the closed session')

const batch = await closeTool.execute({ agents: ['a-1/e-1', 'a-1/e-1', 'a-3', 'a-1'] }, exec())
assertJsonLossless(batch, 'team_close(batch)')
eq(batch.results[0].outcome, 'already-closed', 'first reference of a closed member reports already-closed')
eq(batch.results[1].outcome, 'duplicate', 'repeated reference is deduplicated')
eq(batch.results[2].outcome, 'refused', 'sibling close is refused')
eq(batch.results[3].outcome, 'refused', 'closing yourself is refused')

const selfClose = await closeTool.execute({ agents: ['a-1'] }, exec())
eq(selfClose.results[0].outcome, 'refused', 'closing the caller stays refused')

const rootClose = await closeTool.execute({ agents: ['lead'] }, exec())
eq(rootClose.results[0].outcome, 'refused', 'closing the tree root is refused')

const typo = await closeTool.execute({ agents: ['explrerer'] }, exec())
eq(typo.results[0].outcome, 'unknown', 'an unmatched name is diagnosed as unknown, not as a foreign subtree')

/* Closing a member that keeps its inbox parked: settlement says so. */
const stubborn = makeContext({ agents: { 's-a2': { status: 'idle' } }, keepResident: true })
startPlugin(stubborn)
const stuck = await stubborn.tools.get('team_close').execute({ agents: ['a-1/b-1'] }, { agent: CALLER })
eq(stuck.results[0].settled, false, 'still-resident member reports settled=false')
ok(/still resident/.test(stuck.results[0].detail ?? ''), 'still-resident detail explains the slot risk')

/* An aborted call must not claim an unobserved verdict. */
const controller = new AbortController()
controller.abort()
const cancelled = await closeTool.execute({ agents: ['a-1/g-1'] }, { agent: CALLER, signal: controller.signal })
eq(cancelled.results[0].outcome, 'cancelled', 'an aborted call reports cancelled')

/* ------------------------------------------------------------------ */
/* 6. team_restore                                                     */
/* ------------------------------------------------------------------ */

const restored = await restoreTool.execute({ agents: ['a-1/e-1'] }, exec())
assertJsonLossless(restored, 'team_restore')
eq(restored.results[0].outcome, 'restored', 'restoring a closed member succeeds')
eq(harness.unarchiveCalls.at(-1), 's-a5', 'restore unarchives the session')
eq(harness.messages.length, 0, 'restore without prompt sends no message')

/* Restoring drops the previous run's result: a member that was seen starting
   falls back to idle; one never seen starting is unknown. */
const afterRestore = await overviewTool.execute({}, exec())
const reopened = afterRestore.rows.find((row) => row.name === 'a-1/e-1')
eq(reopened?.status, 'idle', 'a restored member seen starting no longer claims its previous result (idle)')
eq(reopened?.stopReason, undefined, 'a restored member carries no stale stop reason')
eq(reopened?.last, undefined, 'a restored member carries no stale last words')

const resumed = await restoreTool.execute({ agents: ['a-1/e-1', 'a-1/e-1'], prompt: 'continue the scan' }, exec())
eq(resumed.results[0].outcome, 'not-closed', 'restoring an open member reports not-closed')
eq(resumed.results[1].outcome, 'duplicate', 'restore deduplicates repeated references')

const selfRestore = await restoreTool.execute({ agents: ['a-1'] }, exec())
eq(selfRestore.results[0].outcome, 'refused', 'restoring yourself is refused instead of throwing UNAUTHORIZED')

/* Close then restore-and-continue in one sequence. */
await closeTool.execute({ agents: ['a-1/g-1'] }, exec())
const resumedNow = await restoreTool.execute({ agents: ['a-1/g-1'], prompt: 'pick up where you left off' }, exec())
eq(resumedNow.results[0].outcome, 'restored', 'restore-and-continue restores a closed member')
const lastMessage = harness.messages.at(-1)
eq(lastMessage?.targetId, 's-a8', 'prompt is delivered to the restored session')
eq(lastMessage?.content?.[0]?.type, 'text', 'prompt is delivered as a text block')

/* g-1 was never seen starting and has no result: restore must not invent idle. */
const afterResume = await overviewTool.execute({}, exec())
eq(afterResume.rows.find((row) => row.name === 'a-1/g-1')?.status, 'unknown',
  'a restored member never seen starting projects to unknown')
eq(afterResume.rows.find((row) => row.name === 'a-1/g-1')?.last, undefined,
  'a restored member never seen starting has no last words')

/* A one-shot child can never take a prompt: refuse before touching the archive. */
await closeTool.execute({ agents: ['a-1/c-1'] }, exec())
const promptOnOneShot = await restoreTool.execute({ agents: ['a-1/c-1'], prompt: 'continue' }, exec())
eq(promptOnOneShot.results[0].outcome, 'refused', 'prompt on a non-continuable member is refused')
ok(/not continuable/.test(promptOnOneShot.results[0].detail ?? ''), 'non-continuable refusal explains itself')

/* ------------------------------------------------------------------ */
/* 7. hygiene section (scope-only text)                                */
/* ------------------------------------------------------------------ */

const section = harness.sections[0]
eq(section?.name, 'tool:team-janitor', 'the hygiene section is named tool:team-janitor')
ok(typeof section?.order === 'number', 'the hygiene section carries a numeric order')
eq(section?.order, harness.sectionOrderValue, 'the section order comes from getSectionOrder')
ok(harness.sectionOrderCalls.length > 0, 'the section order is queried from the host')
eq(section?.interpolate, false, 'the hygiene section is not interpolated')
ok(typeof section?.text === 'function', 'the hygiene section declares a text callback')

const hygieneRoot = section?.text?.({ scope: ROOT })
ok(typeof hygieneRoot === 'string' && hygieneRoot.includes('team_close'), 'hygiene text for the root mentions team_close')
ok(hygieneRoot?.includes('team_overview'), 'hygiene text for the root mentions team_overview')
ok(hygieneRoot?.includes('team_restore'), 'hygiene text for the root mentions team_restore')
ok(!hygieneRoot?.includes('team_sweep'), 'hygiene text never mentions team_sweep')
ok(typeof hygieneRoot === 'string' && hygieneRoot.length < 260, 'hygiene text stays short')

const hygieneCaller = section?.text?.({ scope: CALLER })
ok(typeof hygieneCaller === 'string' && hygieneCaller.includes('team_close'),
  'hygiene text for a delegating member is non-empty')
const hygieneSibling = section?.text?.({ scope: DELEGATING })
ok(typeof hygieneSibling === 'string' && hygieneSibling.includes('team_close'),
  'hygiene text for a delegating sibling is non-empty')

eq(section?.text?.({ scope: PLAIN }), '', 'a plain subagent gets no hygiene nudge')
eq(section?.text?.({ scope: { id: 's-stranger' } }), '', 'an unknown scope gets no hygiene nudge')
eq(section?.text?.({ scope: undefined }), '', 'an explicit undefined scope gets no hygiene nudge')
eq(section?.text?.(), '', 'a missing context gets no hygiene nudge')
eq(section?.text?.({}), '', 'an empty context gets no hygiene nudge')
eq(section?.text?.({ agent: CALLER, toolSet: new Set(EXPECTED_TOOLS) }), '',
  'without scope the text ignores agent/toolSet (scope-only contract)')

/* A restricted visible set advertises only the tools the model can call. */
const restricted = makeContext({
  agents: { 's-root': { status: 'idle' }, 's-a1': { status: 'idle' } },
  delegating: [ROOT_ID, 's-a1'],
  deny: { 's-a1': ['team_restore', 'team_overview'] },
})
startPlugin(restricted)
const restrictedSection = restricted.sections[0]
const restrictedText = restrictedSection?.text?.({ scope: CALLER })
ok(typeof restrictedText === 'string' && restrictedText.includes('team_close'),
  'a restricted scope still advertises the visible tool')
ok(!restrictedText?.includes('team_overview'), 'a restricted scope does not advertise a hidden tool')
ok(!restrictedText?.includes('team_restore'), 'a restricted scope does not advertise team_restore')
const restrictedClose = restricted.sources[0]?.getAll().find((definition) => definition.name === 'team_close')
eq(restricted.tools.get('team_close', CALLER), restrictedClose, 'the visible tool resolves for the restricted scope')
eq(restricted.tools.get('team_overview', CALLER), undefined, 'a restricted tool does not resolve for the scope')
eq(restricted.tools.get('team_restore', CALLER), undefined, 'a second restricted tool does not resolve either')
ok(restrictedSection?.text?.({ scope: ROOT })?.includes('team_overview'),
  'the unrestricted root still gets the full sentence')

/* tools.get(name, scope) returns the very definition the source contributes. */
eq(harness.tools.get('team_overview', ROOT), overviewTool, 'tools.get(name, scope) returns the very definition for the root')
eq(harness.tools.get('team_close', CALLER), closeTool, 'tools.get(name, scope) returns the very definition for a delegating member')
eq(harness.tools.get('team_restore', PLAIN), undefined, 'tools.get(name, scope) is undefined for a plain child')

/* ------------------------------------------------------------------ */
/* 8. model-facing declaration budget                                  */
/* ------------------------------------------------------------------ */

const wire = mainDefinitions.map((definition) => ({
  type: 'function',
  function: { name: definition.name, description: definition.description, parameters: definition.parameters },
}))
const wireSize = wire.reduce((total, item) => total + JSON.stringify(item).length, 0)
ok(wireSize <= 1500, `three tool declarations stay within 1500 characters (${wireSize})`, wireSize)
for (const item of wire) {
  ok(typeof item.function.name === 'string' && item.function.name.length > 0, `${item.function.name} has a name`)
  ok(typeof item.function.description === 'string' && item.function.description.length > 0, `${item.function.name} has a description`)
  ok(item.function.parameters !== undefined, `${item.function.name} has parameters`)
}

/* ------------------------------------------------------------------ */
/* 9. durable result store                                             */
/* ------------------------------------------------------------------ */

/* Every case below writes under TEMP_ROOT (via DSH_HOME); the real
   ~/.dsh/team-janitor is never touched by this suite. */

/* (a) one coalesced write covers a burst, and the file has the documented shape. */
const writer = startPlugin(makeContext({ agents: { 's-a2': { status: 'idle' } } }))
writer.emit('subagent/end', { id: 's-a2', runId: 'run-p1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'persisted words' }] })
writer.emit('subagent/end', { id: 's-a7', runId: 'run-p2', stopReason: 'aborted' })
writer.emit('subagent/end', { id: 's-a8', runId: 'run-p3', stopReason: 'refusal', lastAssistantMessage: [{ type: 'text', text: 'no' }] })
await sleep(150)
ok(!existsSync(writer.resultsFile), 'a burst inside the write window leaves no file yet (writes are coalesced)')
await sleep(700)
ok(existsSync(writer.resultsFile), 'the results file appears once the write window closes')
const saved = JSON.parse(readFileSync(writer.resultsFile, 'utf8'))
eq(saved.version, 1, 'the results file carries version 1')
eq(typeof saved.updatedAt, 'number', 'the results file carries updatedAt')
eq(Object.keys(saved.results).length, 3, 'one write covered all three runs')
eq(saved.results['s-a2']?.stopReason, 'completed', 'stopReason is persisted')
eq(saved.results['s-a2']?.excerpt, 'persisted words', 'last words are persisted')
eq(saved.results['s-a2']?.runId, 'run-p1', 'runId is persisted')
eq(typeof saved.results['s-a2']?.endedAt, 'number', 'endedAt is persisted')
ok(!existsSync(`${writer.resultsFile}.tmp`), 'the atomic write leaves no temp file behind')

/* (b) a simulated restart: a brand-new plugin instance reads the file back. */
const restarted = startPlugin(
  makeContext({ agents: { 's-a2': { status: 'idle' } } }),
  { dshHome: writer.dshHome },
)
const reloaded = await restarted.tools.get('team_overview').execute({}, exec())
const reloadedRows = new Map(reloaded.rows.map((row) => [row.name, row]))
eq(reloadedRows.get('a-1/b-1')?.status, 'done', 'after a restart the persisted completed run still projects to done')
eq(reloadedRows.get('a-1/b-1')?.last, 'persisted words', 'after a restart the persisted last words are still shown')
eq(reloadedRows.get('a-1/f-1')?.status, 'aborted', 'after a restart the persisted aborted run projects to aborted')
eq(reloadedRows.get('a-1/g-1')?.status, 'refused', 'after a restart the persisted refusal projects to refused')
eq(reloadedRows.get('a-1')?.status, 'unknown', 'a member with no record anywhere is still unknown after a restart')
ok(reloadedRows.get('a-1/b-1')?.status !== 'unknown',
  'a persisted record beats a fresh plugin start (a restart does not erase known results)')

/* (c) a corrupt file never breaks activation: it is moved aside, cache empty. */
const corruptHome = join(TEMP_ROOT, 'corrupt')
mkdirSync(join(corruptHome, 'team-janitor'), { recursive: true })
writeFileSync(resultsFileFor(corruptHome), '{ this is not json', 'utf8')
const corrupt = startPlugin(makeContext({}), { dshHome: corruptHome })
ok(corrupt.warnings.some((message) => /results\.json\.corrupt/.test(message)), 'a corrupt file produces one warning')
ok(existsSync(`${corrupt.resultsFile}.corrupt`), 'the unreadable file is renamed to results.json.corrupt')
const afterCorrupt = await corrupt.tools.get('team_overview').execute({}, exec())
eq(afterCorrupt.rows.find((row) => row.name === 'a-1')?.status, 'unknown', 'a corrupt file leaves an empty cache')

/* A wrong version is a shape problem, not a crash either. */
const wrongVersionHome = join(TEMP_ROOT, 'wrong-version')
mkdirSync(join(wrongVersionHome, 'team-janitor'), { recursive: true })
writeFileSync(resultsFileFor(wrongVersionHome), JSON.stringify({ version: 99, results: {} }), 'utf8')
const wrongVersion = startPlugin(makeContext({}), { dshHome: wrongVersionHome })
ok(existsSync(`${wrongVersion.resultsFile}.corrupt`), 'an unexpected file version is quarantined too')

/* (d) team_restore removes the record from the file, not just from memory. */
const restoreHome = join(TEMP_ROOT, 'restore')
mkdirSync(join(restoreHome, 'team-janitor'), { recursive: true })
writeFileSync(resultsFileFor(restoreHome), JSON.stringify({
  version: 1,
  updatedAt: 1,
  results: { 's-a5': { stopReason: 'completed', endedAt: 1, excerpt: 'old run' } },
}), 'utf8')
const restorer = startPlugin(makeContext({ archived: ['s-a5'] }), { dshHome: restoreHome })
eq(JSON.parse(readFileSync(restorer.resultsFile, 'utf8')).results['s-a5']?.stopReason, 'completed',
  'the seeded record is loaded from disk')
const seeded = await restorer.tools.get('team_overview').execute({}, exec())
eq(seeded.rows.find((row) => row.name === 'a-1/e-1')?.status, 'closed', 'the seeded member still reports closed')
ok(rendered(restorer.tools.get('team_overview'), seeded).includes('result: done'),
  'the seeded member still renders its persisted result')
await restorer.tools.get('team_restore').execute({ agents: ['a-1/e-1'] }, exec())
eq(JSON.parse(readFileSync(restorer.resultsFile, 'utf8')).results['s-a5'], undefined,
  'restoring deletes the record from the file synchronously')

/* (e) the file keeps the same 256-entry cap as the memory cache. */
const capped = startPlugin(makeContext({}))
for (let index = 0; index < 300; index += 1) capped.emit('subagent/end', { id: `s-gen-${index}`, stopReason: 'completed' })
await sleep(800)
const cappedFile = JSON.parse(readFileSync(capped.resultsFile, 'utf8'))
eq(Object.keys(cappedFile.results).length, 256, 'the written file keeps the 256-entry cap')
ok(cappedFile.results['s-gen-299'] !== undefined, 'the newest record survives the cap')
ok(cappedFile.results['s-gen-0'] === undefined, 'the oldest record is evicted')

/* (f) persistResults:false keeps everything in memory only. */
const memoryOnly = startPlugin(makeContext({ agents: { 's-a8': { status: 'idle' } } }), { config: { persistResults: false } })
memoryOnly.emit('subagent/end', { id: 's-a8', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'memory only' }] })
await sleep(700)
ok(!existsSync(memoryOnly.resultsFile), 'persistResults:false writes no file')
const memoryView = await memoryOnly.tools.get('team_overview').execute({}, exec())
eq(memoryView.rows.find((row) => row.name === 'a-1/g-1')?.status, 'done', 'persistResults:false still answers from memory')

/* (g) the store lives in DSH_HOME, never inside the repository. */
ok(!existsSync(join(repo, 'team-janitor')), 'the repository contains no store directory')

/* ------------------------------------------------------------------ */
/* 10. packaging invariants (3.0.0, pure Host)                         */
/* ------------------------------------------------------------------ */

const pkg = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'))
eq(pkg.name, '@xian-yu-zhao/dsh-team-janitor', 'the package ships under the author scope')
eq(pkg.version, '3.0.0', 'the scoped release ships as 3.0.0')
eq(pkg.publishConfig?.access, 'public', 'the scoped package publishes public by default')
eq(pkg.type, 'module', 'package is ESM')
eq(pkg.engines?.dsh, '^0.3.0-rc.2', 'the DSH baseline is gated by engines.dsh')
eq(pkg.engines?.node, '>=20', 'the Node baseline stays >=20')
eq(pkg.dsh?.bundle?.patch, './cordis.patch.yml', 'bundle patch is declared')
eq(pkg.dsh?.client, undefined, 'the removed browser half is no longer declared')
eq(pkg.exports?.['./client'], undefined, 'the package no longer exports ./client')
eq(pkg.exports?.['./locale/*.json'], './locale/*.json', 'the locale metadata export is kept (plugin-detail copy)')
eq(pkg.exports?.['.'], './lib/index.js', 'the package main entry is the Host module')
eq(pkg.exports?.['./icon'], './icon.svg', 'the icon export is kept')
ok(Array.isArray(pkg.files) && pkg.files.includes('lib/'), 'npm package ships lib/')
ok(pkg.files?.includes('locale/'), 'npm package ships locale/ (plugin-detail metadata)')
ok(pkg.files?.includes('docs/'), 'npm package ships docs/')
ok(!pkg.files?.includes('client.js'), 'npm package no longer ships client.js')
ok(!pkg.files?.some((entry) => /results\.json/.test(String(entry))), 'the package never ships a results file')
ok(!/client\.js/.test(pkg.scripts?.check ?? ''), 'the check script no longer checks the deleted client.js')
ok(!/cleared'?\s*marker|Web (?:UI|subagent menu)/i.test(pkg.description ?? ''),
  'the description no longer advertises the removed Web half')

ok(!existsSync(join(repo, 'client.js')), 'client.js is deleted')
ok(existsSync(join(repo, 'locale')), 'locale/ is retained for plugin-detail metadata')
for (const file of ['locale/en.json', 'locale/zh.json']) {
  ok(existsSync(join(repo, file)), `${file} exists`)
  const locale = JSON.parse(await readFile(join(repo, file), 'utf8'))
  ok(typeof locale.meta?.description === 'string' && locale.meta.description.length > 0,
    `${file} carries a meta.description`)
  ok(!/cleared|Web (?:UI|marker|subagent menu)|red .*marker/i.test(locale.meta?.description ?? ''),
    `${file} meta.description no longer mentions a cleared/Web marker`)
}

const vendorImport = /(?:from\s*|require\()\s*['"]@deepseek-ai\//
const host = await readFile(join(repo, 'lib/index.js'), 'utf8')
ok(!vendorImport.test(host), 'lib/index.js imports no @deepseek-ai packages')

/* One rename, one source of truth: patch specifier must equal the package name. */
const patchSource = await readFile(join(repo, 'cordis.patch.yml'), 'utf8')
ok(patchSource.includes(`name: '${pkg.name}'`), 'the bundle patch inserts the current package name')
ok(patchSource.includes('id: team-janitor'), 'the plugin row id stays team-janitor (config continuity)')

/* The removed tool must be gone from every shipped artefact, docs aside. */
for (const file of ['lib/index.js', 'package.json', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json']) {
  const source = await readFile(join(repo, file), 'utf8')
  ok(!/team_sweep/.test(source), `${file} no longer references team_sweep`)
}

ok(/tools\.include\(/.test(host), 'the Host contributes its tools via tools.include')
ok(host.includes('archiveSession'), 'closing still goes through archiveSession')
/* The Host half may write exactly one file: its own results mirror. */
ok(/writeFileSync\(temp, payload\(map\)/.test(host), 'the only file write targets the store temp file')
ok(/renameSync\(temp, file\)/.test(host), 'file writes are atomic (temp + rename)')
eq((host.match(/writeFileSync\(/g) ?? []).length, 1, 'the Host performs exactly one file write (its own results mirror)')
ok(!/\brm\(|unlink\(|rmdir\(/.test(host), 'the Host half never deletes files')
ok(!/session\.v4|sessions\//.test(host), 'the Host half never touches session logs')
ok(/(?:from\s*|import\()\s*['"]node:(?:fs|os|path)['"]/.test(host), 'the Host half may import Node built-ins')

/* The only in-process timer must not keep the host alive. */
ok(/timer\.unref\?\.\(\)/.test(host), 'the write timer is unref-ed')

/* Clean up the throwaway stores this run created. */
rmSync(TEMP_ROOT, { recursive: true, force: true })

/* ------------------------------------------------------------------ */

if (failures > 0) {
  console.error(`\n${failures} of ${checks} checks failed`)
  process.exit(1)
}
console.log(`✓ ${checks} checks passed`)
