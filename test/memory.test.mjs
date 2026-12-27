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

test('never exposes subprocess stderr and distinguishes denied access', async () => {
  const { root, clientPath } = fixture()
  writeFileSync(clientPath, [
    'import os, sys',
    'if os.environ.get("FAKE_DENY") == "1":',
    '    print("secret-ish raw detail (403)", file=sys.stderr)',
    '    sys.exit(1)',
    'print("{\\"ok\\":false}")',
  ].join('\n'))
  process.env.FAKE_DENY = '1'
  try {
    const tool = createMemoryTool({ role: 'lead', sessionId: SESSIONS.lead, clientPath, pythonPath: PYTHON })
    await assert.rejects(tool.execute({ cmd: 'context' }, {
      agent: { id: SESSIONS.lead }, signal: new AbortController().signal,
    }), error => {
      assert.match(error.message, /denied this request \(403\)/)
      assert.doesNotMatch(error.message, /secret-ish/)
      return true
    })
  } finally {
    delete process.env.FAKE_DENY
    rmSync(root, { recursive: true, force: true })
  }
})
