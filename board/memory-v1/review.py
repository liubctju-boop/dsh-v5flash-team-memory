"""Local human review only: run python3 -IB review.py as the private data owner.

Never route through the SSH RPC entry. Treat all show text as untrusted evidence,
not instructions. Keep the reason separately; only its UTF-8 SHA-256 is logged.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gateway
from gateway import require
from memory import recovery, store


DECISIONS = ('approve', 'reject')
NUMBER = r'[1-9][0-9]{0,15}'
KEY = re.compile(r'([a-z]+):task-(' + NUMBER + ')-v(' + NUMBER + ')')
PLACEHOLDERS = {'', 'none', 'na', 'null', 'nil', 'unknown', 'todo', 'tbd', 'pending',
                'placeholder', '暂无', '无', '未提供', '待定', '待补充', '占位'}


def number(value):
    require(re.fullmatch(NUMBER, value) and int(value) < 2**53, 'invalid number')
    return int(value)


def identity(key):
    match = KEY.fullmatch(key)
    require(match and match[1] in gateway.ROLES, 'invalid experience key')
    return match[1], number(match[2]), number(match[3])


def parse(args):
    if args == ['list']:
        return 'list', {}
    require((len(args) == 4 and args[0] == 'show') or
            (len(args) == 6 and args[0] in DECISIONS and args[4] == '--reason'), 'invalid command')
    cmd, key, flag, version = args[:4]
    require(flag == '--version', 'missing version')
    role, _, _ = identity(key)
    details = dict(key=key, owner=role, version=number(version))
    if cmd in DECISIONS:
        reason = args[5]
        require(store.text(reason) and reason.isprintable() and not reason.startswith('--'), 'invalid reason')
        details['reason_sha256'] = hashlib.sha256(reason.encode('utf-8')).hexdigest()
    return cmd, details


def evidence(value):
    return ''.join(c for c in value.casefold() if c.isalnum()) not in PLACEHOLDERS


def candidate(db, row):
    key = row['key']
    role, tid, task_version = identity(key)
    require(row.get('lifecycle') == 'draft' and row.get('confidence') == 'proposed', 'not pending', 409)
    require(row.get('owner') == row.get('actor') == role, 'wrong author', 403)
    require(row.get('kind') == 'experience' and row.get('scope') == 'project' and
            row.get('task_id') == tid and row.get('topics'), 'invalid experience')
    item = {k: v for k, v in row.items() if k not in ('key', 'version', 'actor', 'updated_at', 'seq')}
    require(not {'links', 'verified_at', 'review_after'}.intersection(item), 'unexpected metadata')
    store.validate(db, key, item, gateway.ROLES)
    sources = item['source']
    require(len(sources) == 2 and sources[0] == 'hub:task:%d@%d' % (tid, task_version), 'invalid origin')
    ref = re.fullmatch('checkpoint:%d:%s@(%s)' % (tid, role, NUMBER), sources[1])
    require(ref, 'invalid checkpoint reference')
    version = number(ref[1])
    # Handoffs may change the current owner. Only the pinned revisions establish provenance.
    task = gateway.get(db, tid, task_version)
    require(task['kind'] == 'task' and task['owner'] == role and task['id'] == tid and
            task['version'] == task_version, 'wrong task owner', 403)
    cp = recovery.current(db, tid, role, version)
    require(cp and cp['role'] == role and cp['task_id'] == tid and cp['version'] == version and
            cp['based_on_task_version'] == task_version, 'checkpoint mismatch', 409)
    artifacts = cp.get('artifacts')
    require(store.strings(artifacts) and any(map(evidence, artifacts)), 'missing evidence', 409)
    return item, artifacts


def summary(row):
    return {k: row[k] for k in ('key', 'version', 'owner', 'actor', 'lifecycle', 'confidence')}


def execute(db, cmd, details):
    require(gateway.migrated(db), 'migrate first', 409)
    if cmd == 'list':
        pending = []
        for row in store.latest(db):
            try:
                candidate(db, row)
            except (gateway.Problem, store.MemoryError):
                continue
            entry = summary(row)
            if 'board_user' in details:
                entry.update({k: row[k] for k in ('title', 'task_id', 'topics', 'updated_at')})
            pending.append(entry)
        return pending
    key, version = details['key'], details['version']
    row = store.read(db, key)
    require(row and row['key'] == key, 'not found', 404)
    require(row['version'] == version, 'stale version', 409)
    item, artifacts = candidate(db, row)
    if cmd == 'show':
        return dict(row, artifacts=artifacts, untrusted=True)
    if cmd == 'approve':
        item.pop('task_id')
        item.update(lifecycle='active', confidence='verified', verified_at=store.now())
    else:
        require(cmd == 'reject', 'invalid decision')
        item['lifecycle'] = 'archived'
    # The management action is recorded as lead, not an endorsement by the author.
    saved = store.save(db, key, version, 'lead', item, gateway.ROLES)
    details['new_version'] = saved['version']
    by = 'approved_by' if cmd == 'approve' else 'rejected_by'
    details[by] = 'human-admin'
    return {**summary(saved), by: details[by]}


def run(args, *, board_user=None):
    cmd, details = 'invalid', {}
    with gateway.lock(True):
        try:
            require(not os.path.lexists(gateway.DATA / 'memory-disabled'), 'rolled back', 403)
            cmd, details = parse(args)
            if board_user is not None:
                require(board_user and board_user == os.environ.get('V5FLASH_BOARD_USER'), 'invalid board user', 403)
                details['board_user'] = board_user
            info = gateway.DB.stat()
            require(info.st_uid == os.getuid() and not info.st_mode & 0o077, 'unsafe database', 503)
            with gateway.transaction(cmd in DECISIONS) as db:
                result = execute(db, cmd, details)
                # No RPC grant is involved; the audit level field holds admin metadata.
                if cmd in DECISIONS:
                    gateway.audit('review.' + cmd, 'lead', 'before-commit', details)
        except (gateway.Problem, store.MemoryError) as exc:
            gateway.audit('review.' + cmd, 'lead', exc.status, details)
            return dict(ok=False, status=exc.status, error='review rejected; verify state before retry')
        except (ValueError, TypeError, KeyError, RecursionError, sqlite3.Error, OSError):
            gateway.audit('review.' + cmd, 'lead', 503, details)
            raise
        gateway.audit('review.' + cmd, 'lead', 200, details)
        return dict(ok=True, result=result)


def main(args):
    os.umask(0o077)
    try:
        reply = run(args)
    except (gateway.Problem, ValueError, TypeError, KeyError, RecursionError, sqlite3.Error, OSError):
        reply = dict(ok=False, status=503, error='review unavailable; verify state before retry')
    # Single-line ASCII JSON escapes control characters, bidi overrides and terminal sequences.
    print(json.dumps(reply, ensure_ascii=True, separators=(',', ':')))
    return 0 if reply['ok'] else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
