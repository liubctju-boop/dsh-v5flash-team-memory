"""Independent append-only memory stream. All mutations run in BEGIN IMMEDIATE."""
import json
import re
from datetime import datetime, timezone


class MemoryError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def check(condition, message, status=400):
    if not condition:
        raise MemoryError(message, status)


def migrate(db):
    check(db.in_transaction, '迁移必须在显式事务内执行')
    db.execute('SELECT seq,id,version,data FROM revisions LIMIT 0')
    db.execute('''CREATE TABLE IF NOT EXISTS memory_v1(
        seq INTEGER PRIMARY KEY, key TEXT NOT NULL, version INTEGER NOT NULL,
        data TEXT NOT NULL, UNIQUE(key,version))''')
    db.execute('''CREATE TABLE IF NOT EXISTS checkpoints_v1(
        task_id INTEGER NOT NULL, role TEXT NOT NULL, version INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(task_id,role,version))''')
    db.execute('SELECT seq,key,version,data FROM memory_v1 LIMIT 0')
    db.execute('SELECT task_id,role,version,data FROM checkpoints_v1 LIMIT 0')


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True)


def text(value, limit=500):
    return (isinstance(value, str) and 0 < len(value) <= limit and value.strip()
            and '\0' not in value and not re.search('[\ud800-\udfff]', value))


def strings(value):
    return isinstance(value, list) and len(value) <= 32 and all(text(s) for s in value)


def valid_key(key):
    return isinstance(key, str) and re.fullmatch('[a-z][a-z0-9_.:-]{0,79}', key)


def in_scope(row, role, tid, review):
    """Use the same visibility rules for recovery anchors and context selection."""
    kind = row['kind']
    if review and not (kind == 'decision' or
                       (kind == 'project' and row['actor'] == 'lead') or
                       (kind == 'role_memory' and role == 'review' and row['actor'] != 'development')):
        return False
    if (row.get('scope') == 'role' or kind == 'role_memory') and row['owner'] != role:
        return False
    return row.get('task_id', tid) == tid


def latest(db):
    rows = db.execute('''SELECT seq,data FROM memory_v1 WHERE seq IN
                         (SELECT max(seq) FROM memory_v1 GROUP BY key) ORDER BY seq DESC''')
    return [dict(json.loads(data), seq=seq) for seq, data in rows]


def read(db, key, version=None):
    check(valid_key(key), '记忆键无效')
    if version is None:
        row = db.execute('SELECT data FROM memory_v1 WHERE key=? ORDER BY version DESC LIMIT 1', (key,)).fetchone()
    else:
        check(type(version) is int and 0 < version < 2**53, '版本无效')
        row = db.execute('SELECT data FROM memory_v1 WHERE key=? AND version=?', (key, version)).fetchone()
    return json.loads(row[0]) if row else None


LINKS = ('references', 'derived_from', 'supersedes', 'contradicts', 'depends_on',
         'validates', 'invalidates', 'related_to')
FIELDS = {'kind', 'owner', 'title', 'body', 'source', 'topics', 'lifecycle', 'confidence',
          'links', 'applicability', 'verified_at', 'review_after', 'task_id', 'scope'}


def validate(db, key, item, roles):
    check(isinstance(item, dict) and not item.keys() - FIELDS, '请使用完整记忆正文，不含系统字段')
    kind, owner = item.get('kind'), item.get('owner')
    check(kind in ('project', 'role_memory', 'experience', 'note', 'decision') and owner in tuple(roles), '类型或负责人错误')
    check((key == 'project') == (kind == 'project') and
          (not key.startswith('role:') if kind != 'role_memory' else key == 'role:' + owner), '项目/角色记忆键不匹配')
    check(text(item.get('title'), 120) and text(item.get('body'), 16000), '需要标题和正文')
    check(item.get('source') and strings(item['source']) and strings(item.get('topics', [])), '需要来源列表，主题须为文本列表')
    check(item.get('scope', 'project') in ('project', 'role'), '范围错误')
    check(item.get('lifecycle') in ('draft', 'active', 'stale', 'superseded', 'archived'), '生命周期错误')
    check(item.get('confidence') in ('proposed', 'observed', 'verified', 'confirmed'), '可信状态错误')
    if item['lifecycle'] == 'active':
        check(item['confidence'] in (('confirmed',) if kind == 'decision' else ('verified', 'confirmed')), '未验证不得生效，决策须确认')
    if 'applicability' in item:
        check(text(item['applicability']), '适用条件无效')
    for field in ('verified_at', 'review_after'):
        if field in item:
            try:
                dt = datetime.fromisoformat(item[field])
                check(dt.tzinfo is not None, '时间须含时区')
            except (ValueError, TypeError):
                raise MemoryError('请使用带时区的 ISO 时间')
    if 'task_id' in item:
        n = item['task_id']
        check(type(n) is int and 0 < n < 2**53, '关联任务号无效')
        row = db.execute('SELECT data FROM revisions WHERE id=? LIMIT 1', (n,)).fetchone()
        check(row and json.loads(row[0])['kind'] == 'task', '关联任务不存在')
    links = item.get('links', {})
    check(isinstance(links, dict) and not links.keys() - set(LINKS), '关联关系错误')
    for targets in links.values():
        check(strings(targets) and len(targets) == len(set(targets)), '关联目标须为唯一键列表')
        for target in targets:
            check(target != key and read(db, target), '关联目标不存在或自引用')
    check(len(dump(item)) <= 24000, '记忆过长')


def append(db, key, version, role, data):
    row = dict(data, key=key, version=version+1, actor=role, updated_at=now())
    db.execute('INSERT INTO memory_v1(key,version,data) VALUES(?,?,?)', (key, version+1, dump(row)))
    return row


def save(db, key, version, role, item, roles):
    old = read(db, key)
    check(type(version) is int and version == (old['version'] if old else 0), '记忆版本冲突，重读后合并', 409)
    validate(db, key, item, roles)
    if old:
        check(all(old[k] == item[k] for k in ('kind','owner')), '不能变更类型或负责人')
        check(old['lifecycle'] != 'superseded', '已替代的记忆只读', 409)
    check(role in ('lead', 'knowledge', item['owner']), '不能跨角色写入', 403)
    if item['kind'] in ('decision', 'project') and (item['lifecycle'] == 'active' or (old and old['lifecycle'] == 'active')):
        check(role == 'lead', '项目和决策的生效或撤销须由 lead 确认', 403)
    if item['lifecycle'] == 'active':
        for target in item.get('links', {}).get('supersedes', []):
            prior = read(db, target)
            check(prior['kind'] == item['kind'] and prior['owner'] == item['owner'], '不能跨类型或负责人替代')
            if prior.get('replaced_by') == key:
                continue
            check(prior['lifecycle'] == 'active' and role == 'lead', '仅 lead 能替代生效记录', 409)
            append(db, target, prior['version'], role, dict(prior, lifecycle='superseded', replaced_by=key))
    return append(db, key, version, role, item)


def memories(db, cmd, p, roles):
    key = p.get('key')
    if cmd == 'memory.list':
        return [{k:r[k] for k in ('key','version','title','lifecycle','confidence','owner','kind','seq')}
                for r in latest(db) if (not p.get('owner') or r['owner'] == p['owner'])
                and (not p.get('lifecycle') or r['lifecycle'] == p['lifecycle'])]
    if cmd == 'memory.save':
        return save(db, key, p.get('version'), p['role'], p.get('item'), roles)
    row = read(db, key, p.get('version'))
    check(row, '未找到记忆', 404)
    if cmd == 'memory.get':
        return row
    return [json.loads(r[0]) for r in db.execute('SELECT data FROM memory_v1 WHERE key=? ORDER BY version DESC', (key,))]
