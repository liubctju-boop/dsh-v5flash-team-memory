import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { CLIENT_TIMEOUT_MS, createMemoryTool, normalizeArguments } from '../memory.js'

const sessionId = 'session-development-1234'
const role = 'development'
const exec = { agent: { id: sessionId } }
const item = {
  objective: 'Validate evidence', completed: ['Run tests'], constraints: [],
  artifacts: ['reports/validation.md#results'], next_action: 'Check review',
}
const experience = {
  title: '补写仅使用最新检查点', body: '先回读任务和检查点，避免把旧版本当作最新证据。',
  topics: ['重试', '检查点'], applicability: '检查点已保存但草稿尚未创建时',
}
const save = { cmd: 'checkpoint_save', task_id: 7, task_version: 4, version: 2, item }
const stage = { ...save, cmd: 'stage_save', experience }
const retry = { cmd: 'experience_draft', task_id: 7, task_version: 4, version: 3, experience }
const cp = { ...item, role, task_id: 7, version: 3, based_on_task_version: 4 }
const task = { id: 7, owner: role, version: 4, status: 'blocked' }
const context = { role, task, checkpoint: { role, task_id: 7, version: 3, based_on_task_version: 4 }, needs_review: true }
const key = 'development:task-7-v4'
const draft = {
  kind: 'experience', owner: role, lifecycle: 'draft', confidence: 'proposed', scope: 'project',
  task_id: 7, ...experience, source: ['hub:task:7@4', 'checkpoint:7:development@3'],
}
const row = { ...draft, key, actor: role, version: 1 }
const draftCall = { argv: ['memory', 'save', key, '--version=0'], input: draft }

// Exercise the real process adapter, including its argument vector, stdin, close events and cancellation.
function fakeCLI(replies, config = { writeEnabled: true, stageRoles: [role] }) {
  const calls = []
  const killed = []
  function spawnImpl(exe, args, options) {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = signal => killed.push(signal)
    child.stdin.on('finish', () => {
      assert.equal(exe, '/fake/python')
      assert.deepEqual(args.slice(0, 2), ['-IB', '/fake/team.py'])
      assert.equal(options.env.DSH_SESSION_ID, sessionId)
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe'])
      const raw = child.stdin.read()?.toString()
      const reply = replies[calls.length]
      calls.push({ argv: args.slice(2), input: raw ? JSON.parse(raw) : null })
      if (typeof reply === 'function') return reply(child)
      if (typeof reply === 'number') {
        child.stderr.write(`private failure detail (${reply})`)
        child.emit('close', 1)
      } else {
        child.stdout.write(JSON.stringify(reply) ?? 'invalid response')
        child.emit('close', 0)
      }
    })
    return child
  }
  const tool = createMemoryTool({ role, sessionId, clientPath: '/fake/team.py', pythonPath: '/fake/python', spawnImpl, ...config })
  return { tool, calls, killed }
}

test('stage commands need explicit opt-in and the mapped role; an explicit list also limits checkpoint_save', async () => {
  for (const config of [{}, { stageRoles: [role] }, { writeEnabled: 'true', stageRoles: [role] },
    ...[[], ['lead'], ['*'], [role.toUpperCase()], role, null].map(stageRoles => ({ writeEnabled: true, stageRoles }))]) {
    const { tool, calls } = fakeCLI([], config)
    assert.doesNotMatch(JSON.stringify(tool.parameters), /checkpoint_save|stage_save|experience_draft|"item"|"experience"/)
    // The public schema is not the execution policy.
    tool.parameters.properties.cmd.enum.push('stage_save', 'checkpoint_save', 'experience_draft')
    for (const request of [stage, retry, save]) await assert.rejects(tool.execute(request, exec), /writing is disabled/)
    assert.deepEqual(calls, [])
  }
  const { tool, calls } = fakeCLI([cp], { writeEnabled: true })
  assert.doesNotMatch(JSON.stringify(tool.parameters), /stage_save|experience_draft|"experience"/)
  for (const request of [stage, retry]) await assert.rejects(tool.execute(request, exec), /writing is disabled/)
  assert.deepEqual(await tool.execute(save, exec), cp)
  assert.equal(calls.length, 1)
})

test('stage_save verifies the checkpoint first and creates only a role-owned, task-scoped draft', async () => {
  const { tool, calls } = fakeCLI([cp, row])
  const fields = tool.parameters.properties
  assert.deepEqual(fields.cmd.enum.slice(-3), ['checkpoint_save', 'stage_save', 'experience_draft'])
  assert.deepEqual(fields.experience.required, Object.keys(experience))
  assert.equal(fields.experience.additionalProperties, false)
  assert.equal(tool.isConcurrencySafe({ cmd: 'context' }), true)
  for (const request of [save, stage, retry]) assert.equal(tool.isConcurrencySafe(request), false)
  const pending = tool.execute(stage, exec)
  await assert.rejects(tool.execute(save, exec), /already in progress/)
  assert.deepEqual(await pending, {
    role, task_id: 7, task_version: 4, checkpoint: { status: 'confirmed', version: 3 },
    experience: { status: 'confirmed', key, version: 1 },
  })
  assert.deepEqual(calls, [
    { argv: ['checkpoint', 'save', '--task-id=7', '--task-version=4', '--version=2'], input: item },
    draftCall,
  ])
})

test('stage_save without experience creates just the checkpoint and accepts version zero', async () => {
  const { tool, calls } = fakeCLI([{ ...cp, version: 1 }])
  const result = await tool.execute({ ...save, cmd: 'stage_save', version: 0 }, exec)
  assert.deepEqual(result.checkpoint, { status: 'confirmed', version: 1 })
  assert.deepEqual(result.experience, { status: 'not_requested' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].argv.at(-1), '--version=0')
})

test('rejects invalid experience, credentials, placeholders and overrides before any subprocess', async () => {
  const { tool, calls } = fakeCLI([])
  const invalid = [
    { ...retry, item }, { ...retry, version: 0 }, { ...retry, experience: undefined }, { ...save, experience },
    { ...stage, version: Number.MAX_SAFE_INTEGER }, { ...stage, task_version: 0 }, { ...stage, task_id: 1.5 },
    { ...stage, item: { ...item, experience } }, { ...stage, experience: null },
  ]
  for (const name of ['key', 'kind', 'owner', 'actor', 'scope', 'task_id', 'source', 'lifecycle', 'confidence', 'links', 'version']) {
    invalid.push({ ...stage, experience: { ...experience, [name]: 'override' } })
    if (!(name in stage)) invalid.push({ ...stage, [name]: 'override' })
  }
  for (const patch of [
    { title: ' ' }, { title: 'x'.repeat(121) }, { body: 'x'.repeat(1201) }, { body: 'raw\n'.repeat(13) },
    { body: '```raw```' }, { body: '> quoted logs' }, { body: '\u0000' }, { body: '\ud800' },
    { topics: 'text' }, { topics: [] }, { topics: [' '] }, { topics: [1] }, { topics: ['x'.repeat(49)] },
    { topics: Array(9).fill('tag') }, { applicability: '' }, { applicability: 'x'.repeat(501) },
    { title: 'Cookie: session=data' }, { topics: ['Authorization: Basic foo'] }, { applicability: '密码：不应保存' },
  ]) invalid.push({ ...stage, experience: { ...experience, ...patch } })
  for (const field of Object.keys(experience)) {
    const partial = { ...experience }
    delete partial[field]
    invalid.push({ ...retry, experience: partial })
  }
  for (const secret of ['token=private', 'Bearer fake', '-----BEGIN OPENSSH PRIVATE KEY-----', 'api_key: private', '--token private',
    'https://user:password@example.test', 'a'.repeat(64), 'sk-12345678901234567890', '{"password":"private"}']) {
    invalid.push({ ...stage, experience: { ...experience, body: secret } }, { ...save, item: { ...item, blockers: [secret] } })
  }
  for (const anchor of ['-', '...', 'N/A', 'None', 'TBD', 'TODO', '暂无', '待补充', '占位符']) {
    invalid.push({ ...stage, item: { ...item, artifacts: [anchor] } })
  }
  for (const request of invalid) {
    assert.equal(normalizeArguments(request), undefined)
    await assert.rejects(tool.execute(request, exec), /^Error: Invalid team_memory arguments\.$/)
  }
  assert.deepEqual(calls, [])
})

test('checkpoint failure, stale response or role mismatch stops before draft creation', async () => {
  for (const reply of [403, 409, undefined, { ...cp, role: 'lead' }, { ...cp, task_id: 8 },
    { ...cp, based_on_task_version: 5 }, { ...cp, version: 4 }]) {
    const { tool, calls } = fakeCLI([reply])
    await assert.rejects(tool.execute(stage, exec), /denied|conflict|write outcome is unknown/)
    assert.equal(calls.length, 1)
  }
})

test('failed, duplicate or untrusted draft response preserves confirmed checkpoint, never retries or echoes stderr', async () => {
  for (const reply of [403, 409, undefined, { ...row, version: 2 }, { ...row, actor: 'lead' }, { ...row, owner: 'lead' },
    { ...row, lifecycle: 'active' }, { ...row, key: 'development:other' }, { ...row, task_id: 8 }, { ...row, source: [] }]) {
    const { tool, calls } = fakeCLI([cp, reply])
    const result = await tool.execute(stage, exec)
    assert.deepEqual(result.checkpoint, { status: 'confirmed', version: 3 })
    assert.equal(result.experience.status, 'unconfirmed')
    assert.equal(result.experience.key, key)
    assert.match(result.experience.next_action, /memory_get.*404.*experience_draft/)
    assert.doesNotMatch(JSON.stringify(result), /private failure detail/)
    if (typeof reply === 'number') assert.ok(result.experience.error.includes(String(reply)))
    assert.equal(calls.length, 2)
  }
})

test('explicit draft retry verifies the latest checkpoint and task; a second create conflicts without overwriting', async () => {
  const { tool, calls } = fakeCLI([cp, context, row, cp, context, 409])
  const result = await tool.execute(retry, exec)
  assert.deepEqual(result.checkpoint, { status: 'verified', version: 3 })
  assert.deepEqual(result.experience, { status: 'confirmed', key, version: 1 })
  const expected = [
    { argv: ['checkpoint', 'get', '--task-id=7'], input: null },
    { argv: ['context', '--task-id=7'], input: null },
    draftCall,
  ]
  assert.deepEqual(calls, expected)
  const conflict = await tool.execute(retry, exec)
  assert.equal(conflict.experience.status, 'unconfirmed')
  assert.match(conflict.experience.error, /409/)
  assert.deepEqual(calls.slice(3), expected)
})

test('draft retry refuses another owner, finished task, stale or historical checkpoint, and missing evidence', async () => {
  for (const replies of [
    [404], [{ ...cp, role: 'lead' }], [{ ...cp, version: 4 }], [{ ...cp, based_on_task_version: 3 }],
    [{ ...cp, artifacts: ['none'] }], [cp, { ...context, checkpoint: { historical_version: 3 } }],
    [cp, { ...context, checkpoint: { ...cp, version: 4 } }], [cp, { ...context, role: 'lead' }],
    ...[{ owner: 'lead' }, { status: 'done' }, { version: 5 }, { id: 8 }].map(change =>
      [cp, { ...context, task: { ...task, ...change } }]),
  ]) {
    const { tool, calls } = fakeCLI(replies)
    await assert.rejects(tool.execute(retry, exec), /not found|unavailable|no draft attempted/)
    assert.equal(calls.length, replies.length)
    assert.ok(calls.every(call => call.input === null))
  }
})

test('unloading after checkpoint confirmation prevents the second subprocess and preserves the result', async () => {
  const lifetime = new AbortController()
  const { tool, calls } = fakeCLI([child => {
    child.stdout.write(JSON.stringify(cp))
    child.emit('close', 0)
    lifetime.abort()
  }], { writeEnabled: true, stageRoles: [role], lifetime: lifetime.signal })
  const result = await tool.execute(stage, exec)
  assert.deepEqual(result.checkpoint, { status: 'confirmed', version: 3 })
  assert.equal(result.experience.status, 'unconfirmed')
  await assert.rejects(tool.execute(retry, exec), /not available/)
  assert.equal(calls.length, 1)
})

test('rejects foreign sessions and shares one deadline below host timeout across all subprocesses', async t => {
  const timeout = new AbortController()
  const timer = t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const { tool, calls, killed } = fakeCLI([cp, context, () => timeout.abort()])
  await assert.rejects(tool.execute(stage, { agent: { id: 'session-unknown' } }), /not available/)
  assert.deepEqual(calls, [])
  const result = await tool.execute(retry, exec)
  assert.equal(timer.mock.callCount(), 1)
  assert.deepEqual(timer.mock.calls[0].arguments, [CLIENT_TIMEOUT_MS])
  assert.ok(CLIENT_TIMEOUT_MS < tool.timeoutMs)
  assert.deepEqual(killed, ['SIGKILL'])
  assert.equal(result.experience.status, 'unconfirmed')
  assert.equal(calls.length, 3)
})
