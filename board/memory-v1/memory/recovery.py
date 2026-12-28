"""Checkpoint writes never change task state or advance a role's cursor."""
import json
from .store import check, dump, in_scope, latest, now, strings, text


def anchors(records, role, tid):
    """Compare sets, not just timestamps: moving a constraint out of scope matters too."""
    visible = {r['key']:r for r in records if r['lifecycle'] == 'active'
               and in_scope(r, role, tid, role == 'review')}
    pending = [key for key,r in visible.items() if r['kind'] in ('decision','project','role_memory')
               or r.get('task_id') == tid]
    versions = {}
    while pending:
        key = pending.pop()
        if key in versions or key not in visible:
            continue
        row = visible[key]
        versions[key] = row['version']
        pending.extend(row.get('links', {}).get('depends_on', []))
    return versions


def current(db, task_id, role, version=None):
    if version is None:
        row = db.execute('SELECT data FROM checkpoints_v1 WHERE task_id=? AND role=? '
                         'ORDER BY version DESC LIMIT 1', (task_id, role)).fetchone()
    else:
        check(type(version) is int and 0 < version < 2**53, '检查点版本无效')
        row = db.execute('SELECT data FROM checkpoints_v1 WHERE task_id=? AND role=? AND version=?',
                         (task_id, role, version)).fetchone()
    return json.loads(row[0]) if row else None


def checkpoint(db, cmd, p, get):
    role, tid = p['role'], p.get('task_id')
    task = get(db, tid)
    check(task['kind'] == 'task', '必须指定任务')
    if cmd == 'checkpoint.get':
        cp = current(db, tid, role, p.get('version'))
        check(cp, '未找到检查点', 404)
        return cp
    check(task['owner'] == role and task['status'] != 'done', '非当前负责人或任务已完成', 409)
    last = current(db, tid, role)
    version = p.get('version')
    check(type(version) is int and version == (last['version'] if last else 0), '检查点版本冲突', 409)
    base = p.get('task_version')
    check(type(base) is int and base == task['version'], '任务版本已改变', 409)
    item = p.get('item')
    lists = {'completed','failed_attempts','artifacts','constraints','blockers','unverified'}
    check(isinstance(item, dict) and not item.keys() - lists - {'objective','in_progress','next_action'}, '检查点字段错误')
    check(all(text(item.get(k), 1500) for k in ('objective','next_action')) and
          text(item.get('in_progress', '无'), 1500), '需填写目标和下一步')
    check(all(strings(item.get(k, [])) for k in lists) and 'constraints' in item and
          'completed' in item and item.get('artifacts'), '需要已完成事项、约束列表和至少一个证据锚点')
    check(len(dump(item)) <= 16000, '检查点过长')
    seq = db.execute('SELECT coalesce(max(seq),0) FROM revisions').fetchone()[0]
    mem = db.execute('SELECT coalesce(max(seq),0) FROM memory_v1').fetchone()[0]
    cp = dict(item, role=role, task_id=tid, version=version+1, based_on_task_version=base,
              anchors=anchors(latest(db), role, tid),
              hub_seq=seq, memory_seq=mem, saved_at=now())
    db.execute('INSERT INTO checkpoints_v1 VALUES(?,?,?,?)', (tid, role, version+1, dump(cp)))
    return cp


def recovery(db, task, role, decisions, review, records):
    tid = task['id']
    cp = None if review and role != 'review' else current(db, tid, role)
    checks = []
    if task['owner'] != role:
        checks.append('非当前负责人，仅读取')
    if task['status'] in ('blocked', 'done'):
        checks.append('任务状态：' + task['status'])
    if not cp:
        checks.append('无本人检查点，先读原任务并核对现状')
    elif cp['based_on_task_version'] != task['version']:
        checks.append('检查点基于旧任务版本，须重新核对')
    if cp and task['owner'] == role and cp['based_on_task_version'] == task['version']:
        if any(r['seq'] > cp['hub_seq'] for r in decisions):
            checks.append('检查点后 Hub 决策有变更')
        if cp.get('anchors') != anchors(records, role, tid):
            checks.append('关键记忆版本或适用范围已变更，需核对约束')
        if cp.get('blockers'):
            checks.append('检查点存在未解除阻塞')
        return cp, checks
    # Never replay a stale next action or another role's working notes.
    if cp and not review:
        return {'historical_version': cp['version'], 'based_on_task_version':cp['based_on_task_version']}, checks
    return None, checks
