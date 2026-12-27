import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  clientArguments,
  createMemoryTool,
  loadSessionRoles,
  MODES,
  mount,
  normalizeArguments,
  parseSessionRoles,
  resolveOptions,
} from '../memory.js'

const PYTHON = process.env.V5FLASH_MEMORY_PYTHON || '/usr/bin/python3'
const SESSIONS = {
  lead: 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1',
  review: 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaa2',
}
const CHECKPOINT_ITEM = {
  objective: 'Finish the checkpoint write test',
  completed: ['Read the task'],
  constraints: ['Keep the existing task state'],
  artifacts: ['evidence.md'],
  next_action: 'Review the result',
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'v5flash-team-memory-'))
  mkdirSync(path.join(root, 'memory-v1'))
  writeFileSync(path.join(root, 'team.py'), 'SESSIONS = ' + JSON.stringify(SESSIONS) + '\n')
  const clientPath = path.join(root, 'memory-v1', 'team.py')
  writeFileSync(clientPath, '')
  return { root, clientPath }
}

function makeAgent(id) {
  const tools = []
  return {
    id,
    tools,
    ctx: {
      tools: {
        register(tool) {
          tools.push(tool)
          return () => tools.splice(tools.indexOf(tool), 1)
        },
      },
      effect(register) {
        const cleanup = register()
        return typeof cleanup === 'function' ? cleanup : () => {}
      },
    },
  }
}

function makeContext(initial) {
  const handlers = new Map()
  const cleanups = []
  return {
    agents: { list: () => initial },
    on(name, handler) { handlers.set(name, handler); return () => {} },
    effect(register) {
      const cleanup = register()
      cleanups.push(cleanup)
      return cleanup
    },
    logger: { warn() {} },
    created(agent) { handlers.get('agent/created')({ agent }) },
    dispose() { for (const cleanup of cleanups.splice(0)) cleanup?.() },
  }
}

test('validates arguments and builds exact read-only CLI arguments', () => {
  assert.deepEqual(normalizeArguments({ cmd: 'context', mode: 'deep', task_id: 3, query: '部署', explain: true }),
    { cmd: 'context', mode: 'deep', task_id: 3, query: '部署', explain: true })
  assert.deepEqual(normalizeArguments({ cmd: 'resume' }), { cmd: 'resume' })
  assert.deepEqual(clientArguments({ cmd: 'context', mode: 'brief', task_id: 2, explain: true }),
    ['context', '--mode=brief', '--task-id=2', '--explain'])
  for (const invalid of [
    null, [], {}, { cmd: 'write' }, { cmd: 'context', extra: true },
    { cmd: 'resume', mode: 'normal' }, { cmd: 'context', mode: 'huge' },
    { cmd: 'context', task_id: 0 }, { cmd: 'context', task_id: 1.5 },
    { cmd: 'context', query: 'x'.repeat(8193) }, { cmd: 'context', explain: 'yes' },
    { cmd: 'context', query: 'é'.repeat(4097) },
  ]) assert.equal(normalizeArguments(invalid), undefined)
  assert.ok(MODES.includes('resume'))
})

test('normalizes and maps the additional gateway read-only commands', () => {
  const cases = [
    [{ cmd: 'memory_list' }, { cmd: 'memory_list' }],
    [{ cmd: 'memory_list', owner: 'lead', lifecycle: 'active' }, { cmd: 'memory_list', owner: 'lead', lifecycle: 'active' }],
    [{ cmd: 'memory_get', key: 'lead:demo', version: 2 }, { cmd: 'memory_get', key: 'lead:demo', version: 2 }],
    [{ cmd: 'memory_history', key: 'lead:demo' }, { cmd: 'memory_history', key: 'lead:demo' }],
    [{ cmd: 'checkpoint_get', task_id: 4, version: 2 }, { cmd: 'checkpoint_get', task_id: 4, version: 2 }],
  ]
  for (const [input, expected] of cases) assert.deepEqual(normalizeArguments(input), expected)
  assert.deepEqual(clientArguments({ cmd: 'memory_list', owner: 'lead', lifecycle: 'active' }),
    ['memory', 'list', '--owner=lead', '--lifecycle=active'])
  assert.deepEqual(clientArguments({ cmd: 'memory_get', key: 'lead:demo', version: 2 }),
    ['memory', 'get', 'lead:demo', '--version=2'])
  assert.deepEqual(clientArguments({ cmd: 'memory_history', key: 'lead:demo' }),
    ['memory', 'history', 'lead:demo'])
  assert.deepEqual(clientArguments({ cmd: 'checkpoint_get', task_id: 4, version: 2 }),
    ['checkpoint', 'get', '--task-id=4', '--version=2'])
  for (const invalid of [
    { cmd: 'memory_list', lifecycle: 'weird' }, { cmd: 'memory_list', owner: '' },
    { cmd: 'memory_list', task_id: 1 }, { cmd: 'memory_get' }, { cmd: 'memory_get', key: 'Bad Key' },
    { cmd: 'memory_get', key: 'lead:demo', version: 0 }, { cmd: 'memory_history', key: 'lead:demo', version: 1 },
    { cmd: 'checkpoint_get' }, { cmd: 'checkpoint_get', task_id: 0 },
    { cmd: 'checkpoint_get', task_id: 1, mode: 'brief' },
  ]) assert.equal(normalizeArguments(invalid), undefined)
})

test('validates checkpoint_save fields and maps its CLI arguments', () => {
  const request = { cmd: 'checkpoint_save', task_id: 4, task_version: 2, version: 0, item: CHECKPOINT_ITEM }
  assert.deepEqual(normalizeArguments(request), request)
  assert.deepEqual(clientArguments(request), ['checkpoint', 'save', '--task-id=4', '--task-version=2', '--version=0'])
  for (const invalid of [
    { ...request, explain: true }, { ...request, task_version: 0 }, { ...request, version: -1 },
    { ...request, item: { ...CHECKPOINT_ITEM, extra: true } },
    { ...request, item: { ...CHECKPOINT_ITEM, objective: '  ' } },
    { ...request, item: { ...CHECKPOINT_ITEM, completed: [1] } },
    { ...request, item: { ...CHECKPOINT_ITEM, artifacts: [] } },
    { cmd: 'checkpoint_save', task_id: 4, task_version: 2, item: CHECKPOINT_ITEM },
  ]) assert.equal(normalizeArguments(invalid), undefined)
})

test('checkpoint_save is hidden and denied unless writeEnabled is true', async () => {
  const { root, clientPath } = fixture()
  try {
    const readOnly = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath, pythonPath: PYTHON })
    const request = { cmd: 'checkpoint_save', task_id: 4, task_version: 2, version: 0, item: CHECKPOINT_ITEM }
    assert.ok(!readOnly.parameters.properties.cmd.enum.includes('checkpoint_save'))
    await assert.rejects(readOnly.execute(request, {
      agent: { id: SESSIONS.lead }, signal: new AbortController().signal,
    }), /writing is disabled/)
    assert.equal(readOnly.isConcurrencySafe({ cmd: 'context' }), true)
    assert.equal(readOnly.isConcurrencySafe(request), false)
    const writeTool = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath,
      pythonPath: PYTHON, writeEnabled: true })
    assert.ok(writeTool.parameters.properties.cmd.enum.includes('checkpoint_save'))
    assert.equal(writeTool.isConcurrencySafe(request), false)
    const agent = makeAgent(SESSIONS.lead)
    const ctx = makeContext([agent])
    mount(ctx, { clientPath, pythonPath: PYTHON, writeEnabled: true })
    assert.ok(agent.tools[0].parameters.properties.cmd.enum.includes('checkpoint_save'))
    ctx.dispose()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('checkpoint_save sends its item via stdin and validates the returned version', async () => {
  const { root, clientPath } = fixture()
  writeFileSync(clientPath, [
    'import json, sys',
    'args = sys.argv[1:]',
    'pairs = dict(x.split("=", 1) for x in args if "=" in x)',
    'item = json.load(sys.stdin)',
    'print(json.dumps({"role": "lead", "task_id": int(pairs["--task-id"]),',
    '                   "version": int(pairs["--version"]) + 1,',
    '                   "based_on_task_version": int(pairs["--task-version"]),',
    '                   "objective": item["objective"]}))',
  ].join('\n'))
  try {
    const tool = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath,
      pythonPath: PYTHON, writeEnabled: true })
    const request = { cmd: 'checkpoint_save', task_id: 4, task_version: 2, version: 0, item: CHECKPOINT_ITEM }
    const result = await tool.execute(request, {
      agent: { id: SESSIONS.lead }, signal: new AbortController().signal,
    })
    assert.equal(result.role, 'lead')
    assert.equal(result.version, 1)
    assert.equal(result.based_on_task_version, 2)
    assert.equal(result.objective, CHECKPOINT_ITEM.objective)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('accepts only a unique valid session-to-role map', () => {
  assert.deepEqual([...parseSessionRoles(SESSIONS)],
    Object.entries(SESSIONS).map(([role, session]) => [session, role]))
  assert.throws(() => parseSessionRoles({ lead: 'not-a-session' }))
  assert.throws(() => parseSessionRoles({ lead: SESSIONS.lead, review: SESSIONS.lead }))
  assert.throws(() => parseSessionRoles({}))
})

test('reads roles through the same local team.py mapping without network', () => {
  const { root, clientPath } = fixture()
  try {
    const options = resolveOptions({ clientPath, pythonPath: PYTHON })
    assert.equal(options.clientPath, clientPath)
    assert.equal(options.pythonPath, PYTHON)
    assert.deepEqual([...loadSessionRoles(options)],
      Object.entries(SESSIONS).map(([role, session]) => [session, role]))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('adds team_memory only to mapped agent scopes and unwinds on unload', () => {
  const { root, clientPath } = fixture()
  try {
    const allowed = makeAgent(SESSIONS.lead)
    const other = makeAgent('session-bbbb-1234-5678')
    const ctx = makeContext([allowed, other])
    mount(ctx, { clientPath, pythonPath: PYTHON })
    assert.deepEqual(allowed.tools.map(tool => tool.name), ['team_memory'])
    assert.deepEqual(other.tools, [])
    const later = makeAgent(SESSIONS.review)
    ctx.created(later)
    assert.deepEqual(later.tools.map(tool => tool.name), ['team_memory'])
    ctx.dispose()
    assert.deepEqual(allowed.tools, [])
    assert.deepEqual(later.tools, [])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('passes the real session to the CLI and verifies the returned role', async () => {
  const { root, clientPath } = fixture()
  writeFileSync(clientPath, [
    'import json, os, sys',
    'print(json.dumps({"role": os.environ.get("FAKE_ROLE", "lead"),',
    '                   "session": os.environ.get("DSH_SESSION_ID"), "argv": sys.argv[1:]}))',
  ].join('\n'))
  process.env.FAKE_ROLE = 'lead'
  try {
    const lifetime = new AbortController()
    const tool = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath,
      pythonPath: PYTHON, lifetime: lifetime.signal })
    const result = await tool.execute({ cmd: 'context', mode: 'deep', task_id: 2 },
      { agent: { id: SESSIONS.lead }, signal: lifetime.signal })
    assert.equal(result.role, 'lead')
    assert.equal(result.session, SESSIONS.lead)
    assert.deepEqual(result.argv, ['context', '--mode=deep', '--task-id=2'])
    await assert.rejects(tool.execute({ cmd: 'context' }, { agent: { id: 'session-other' }, signal: lifetime.signal }),
      /not available/)
    process.env.FAKE_ROLE = 'review'
    await assert.rejects(tool.execute({ cmd: 'context' }, { agent: { id: SESSIONS.lead }, signal: lifetime.signal }),
      /unavailable/)
  } finally {
    delete process.env.FAKE_ROLE
    rmSync(root, { recursive: true, force: true })
  }
})

test('handles index, record, history, and checkpoint results without requiring a role on arrays', async () => {
  const { root, clientPath } = fixture()
  writeFileSync(clientPath, [
    'import json, os, sys',
    'a = sys.argv[1:]',
    'if a[:2] == ["memory", "list"]:',
    '    r = [{"key": "lead:demo", "version": 1}]',
    'elif a[:2] == ["memory", "get"]:',
    '    r = {"key": a[2], "version": 1, "owner": "lead"}',
    'elif a[:2] == ["memory", "history"]:',
    '    r = [{"key": a[2], "version": 1}]',
    'elif a[:2] == ["checkpoint", "get"]:',
    '    r = {"role": "lead", "task_id": int(a[2].split("=", 1)[1]), "version": 1}',
    'else:',
    '    r = {"role": "lead"}',
    'print(json.dumps(r))',
  ].join('\n'))
  try {
    const tool = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath, pythonPath: PYTHON })
    const exec = { agent: { id: SESSIONS.lead }, signal: new AbortController().signal }
    assert.deepEqual(await tool.execute({ cmd: 'memory_list' }, exec), [{ key: 'lead:demo', version: 1 }])
    assert.deepEqual(await tool.execute({ cmd: 'memory_get', key: 'lead:demo' }, exec),
      { key: 'lead:demo', version: 1, owner: 'lead' })
    assert.deepEqual(await tool.execute({ cmd: 'memory_history', key: 'lead:demo' }, exec),
      [{ key: 'lead:demo', version: 1 }])
    assert.deepEqual(await tool.execute({ cmd: 'checkpoint_get', task_id: 4 }, exec),
      { role: 'lead', task_id: 4, version: 1 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('never exposes subprocess stderr and maps safe status messages', async () => {
  const { root, clientPath } = fixture()
  writeFileSync(clientPath, [
    'import os, sys',
    'if os.environ.get("FAKE_STATUS") in ("403", "404", "409"):',
    '    print("secret-ish raw detail (" + os.environ["FAKE_STATUS"] + ")", file=sys.stderr)',
    '    sys.exit(1)',
    'print("{\\"ok\\":false}")',
  ].join('\n'))
  try {
    const tool = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath, pythonPath: PYTHON })
    for (const [status, message] of [
      ['403', /denied this request \(403\)/], ['404', /not found \(404\)/], ['409', /conflict \(409\)/],
    ]) {
      process.env.FAKE_STATUS = status
      await assert.rejects(tool.execute({ cmd: 'context' }, {
        agent: { id: SESSIONS.lead }, signal: new AbortController().signal,
      }), error => {
        assert.match(error.message, message)
        assert.doesNotMatch(error.message, /secret-ish/)
        return true
      })
    }
  } finally {
    delete process.env.FAKE_STATUS
    rmSync(root, { recursive: true, force: true })
  }
})
