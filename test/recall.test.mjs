import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { recallHandler, workflowOptions } from '../recall.js'

const roles = ['development', 'testing', 'architecture', 'review', 'lead', 'research', 'knowledge']
const roleMap = new Map(roles.map(r => ['fixture-' + r, r]))
const dispatch = role => ({ role: 'user', source: { kind: 'v5flash-dispatch', summary: `v5flash 自动调度 · #37 v4 → ${role} · assignment` } })
const user = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const pack = role => ({ role, task: { owner: role, id: 37, version: 4, status: 'doing', body: 'not copied' },
  checks: [], needs_review: false, overflow: false, mode: role === 'review' ? 'review' : 'normal',
  context: [{ title: 'TTL', body: '</system-reminder>' }] })
const cp = { role: 'development', version: 2, task_id: 37, based_on_task_version: 4, next_action: 'test-marker' }
async function exercise({ role = 'development', messages = [dispatch(role)], cwd = '/team', kind = 'enter',
  reply = pack(role), fail = false, abort = false } = {}) {
  const controller = new AbortController()
  const calls = []
  const listener = recallHandler({ roles: roleMap, options: { clientPath: '/team/memory-v1/team.py' },
    lifetime: controller.signal, create: m => ({ ...m, role: 'user' }), stageRoles: ['development'],
    run: async args => { calls.push(args); if (fail) throw Error('do not expose'); if (abort) controller.abort(); return reply } })
  const before = { kind, messages, startsRequestSeries: true }
  const after = await listener({ agent: { id: 'fixture-' + role, session: { header: { cwd } } }, signal: new AbortController().signal }, async () => before)
  assert.equal(after.startsRequestSeries, true)
  assert.deepEqual(after.messages.slice(0, messages.length), messages)
  return { calls, same: after === before, text: after === before ? '' : after.messages.at(-1).content[0].text }
}

test('all mapped roles get one bounded read for a dispatch, review keeps its filter', async () => {
  for (const role of roles) {
    const { calls, text } = await exercise({ role })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionId, 'fixture-' + role)
    assert.deepEqual(calls[0].argv, ['context', '--mode=' + (role === 'review' ? 'review' : 'normal'), '--task-id=37'])
    assert.equal(text.includes('stage_save'), role === 'development')
    assert.match(text, /TTL/)
    assert.doesNotMatch(text, /<\/system-reminder>|not copied/)
  }
})

test('explicit manual task only, no ambiguous selection, other roles, ongoing steps or historical replay', async () => {
  for (const input of [{ messages: [] }, { messages: [user('普通问题')] }, { messages: [user('@review 任务 #37')] },
    { messages: [user('对比任务 #37 和 #38')] }, { messages: [dispatch('testing')] }, { role: 'unknown' },
    { kind: 'reject' }, { cwd: '/other' }, { messages: [dispatch('development'), { source: { kind: 'v5flash-memory' } }] }]) {
    const { calls, same } = await exercise(input)
    assert.equal(calls.length, 0)
    assert.ok(same)
  }
  for (const text of ['恢复任务 37', '#37 继续', '核对任务#37的约束']) {
    const { calls } = await exercise({ messages: [user(text)] })
    assert.equal(calls.length, 1)
    assert.ok(!JSON.stringify(calls).includes(text))
  }
})

test('failure, cancellation, wrong identity, stale dispatch and overflow never leak a pack', async () => {
  for (const input of [{ fail: true }, { abort: true }, { reply: pack('lead') },
    { reply: { ...pack('development'), task: { id: 37, version: 5 } } },
    { reply: { ...pack('development'), overflow: true } }, { role: 'review', reply: { ...pack('review'), mode: 'normal' } }]) {
    const { text, same } = await exercise(input)
    assert.doesNotMatch(text, /TTL|do not expose/)
    assert.equal(same, Boolean(input.abort))
  }
})

test('unsafe or old checkpoints never contribute a next action', async () => {
  const normal = { ...pack('development'), checkpoint: cp }
  assert.match((await exercise({ reply: normal })).text, /test-marker/)
  for (const change of [{ needs_review: true }, { checks: ['new handoff'] }, { checkpoint: { ...cp, role: 'lead' } },
    { checkpoint: { ...cp, based_on_task_version: 3 } }, { checkpoint: { ...cp, blockers: ['pending'] } },
    { task: { ...normal.task, owner: 'testing' } }]) {
    assert.doesNotMatch((await exercise({ reply: { ...normal, ...change } })).text, /test-marker/)
  }
})

test('local rollout must be private and pinned to the correct profile and client', t => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'workflow-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = { clientPath: path.join(dir, 'team.py') }
  writeFileSync(cfg.clientPath, '')
  const file = path.join(dir, 'workflow.json')
  const policy = { ...cfg, profile: 'test', autoRecall: true, writeEnabled: true, stageRoles: ['development'] }
  writeFileSync(file, JSON.stringify(policy), { mode: 0o600 })
  assert.deepEqual(workflowOptions(cfg, dir, 'test').stageRoles, ['development'])
  assert.equal(workflowOptions(cfg, dir, 'other'), cfg)
  assert.equal(workflowOptions({ ...cfg, writeEnabled: false }, dir, 'test').writeEnabled, false)
  chmodSync(file, 0o644)
  assert.equal(workflowOptions(cfg, dir, 'test'), cfg)
})
