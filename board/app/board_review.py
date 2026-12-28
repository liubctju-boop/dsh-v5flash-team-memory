"""SSO-only board adapter. The memory gateway remains outside the Web process."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from flask import jsonify, request
from itsdangerous import BadData, URLSafeTimedSerializer

from hub import BOARD_HOST, BOARD_USER, ROLES, Problem, number, require

ROOT = Path(__file__).resolve().parents[1]
BOARD = 'https://' + BOARD_HOST + '/'
UNAVAILABLE = '知识审核暂不可用，请先核对待审列表，不要重复提交。'
STALE = '草稿已变更、已处理或审核已过期，请重新查看待审列表。'
# Use a fresh interpreter for the gateway's process-wide import paths and locks.
# Only the installed sibling is importable here. No SSH, shell or reason in argv.
RUN = '''
import json, os, sys
os.umask(0o077)
sys.path.insert(0, sys.argv[1])
import review
user, args = json.load(sys.stdin)
print(json.dumps(review.run(args, board_user=user)))
'''


def invoke(user, *args):
    try:
        proc = subprocess.run([sys.executable, '-IB', '-c', RUN, str(ROOT / 'memory-v1')],
                              input=json.dumps([user, args]).encode(), capture_output=True,
                              timeout=12, check=True, env={'LANG': 'C.UTF-8', 'V5FLASH_BOARD_USER': BOARD_USER})
        reply = json.loads(proc.stdout)
        if reply['ok'] is True:
            return reply['result']
        if reply.get('status') in (404, 409):
            raise Problem(STALE, 409)
        if reply.get('status') == 400:
            raise Problem('审核参数或证据无效，请重新核对。')
    except (OSError, subprocess.SubprocessError, TypeError, ValueError, KeyError, AttributeError):
        pass
    raise Problem(UNAVAILABLE, 503)


def signer(data):
    path = data / 'board-review.key'
    try:
        info = path.stat()
        require(data == ROOT / 'data' and path.resolve() == path and path.is_file() and
                info.st_uid == os.getuid() and not info.st_mode & 0o077 and info.st_size == 32,
                UNAVAILABLE, 503)
        return URLSafeTimedSerializer(path.read_bytes(), salt='v5flash-review-v1')
    except OSError:
        raise Problem(UNAVAILABLE, 503)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), '审核字段重复。')
    return obj


def register(app, data):
    @app.post('/api/review/<action>')
    def review(action):
        # Hub before_request has already checked the peer, SSO, origin and JSON.
        user = request.headers.get('X-Forwarded-User')
        require(BOARD_USER and user == BOARD_USER, '仅允许本人审核。', 403)
        require(request.referrer in (BOARD, BOARD + 'index.html'), '请从统一看板打开知识审核。', 403)
        require(action in ('list', 'show', 'decide'), '未知审核操作。', 404)
        raw = request.get_data()
        require(len(raw) <= 8192, '审核请求过大。', 413)
        try:
            obj = json.loads(raw.decode('utf-8'), object_pairs_hook=unique)
        except (ValueError, RecursionError):
            raise Problem('审核格式无效。')
        fields = set() if action == 'list' else {'key', 'version'}
        if action == 'decide':
            fields.update(('decision', 'reason', 'ticket', 'confirmed'))
        require(isinstance(obj, dict) and set(obj) == fields, '审核字段无效。')
        token = signer(data)
        if action == 'list':
            rows = invoke(user, 'list')
            require(isinstance(rows, list), UNAVAILABLE, 503)
            return jsonify(items=rows)
        key, version = obj['key'], number(obj['version'])
        match = isinstance(key, str) and re.fullmatch(r'([a-z]+):task-([1-9][0-9]{0,15})-v([1-9][0-9]{0,15})', key)
        require(match and match[1] in ROLES, '草稿编号无效。')
        args = (key, '--version', str(version))
        identity = [user, key, version]
        if action == 'show':
            row = invoke(user, 'show', *args)
            require(isinstance(row, dict) and row.get('untrusted') is True and row.get('key') == key
                    and row.get('version') == version and row.get('lifecycle') == 'draft', UNAVAILABLE, 503)
            return jsonify(item=row, ticket=token.dumps(identity))
        decision, reason = obj['decision'], obj['reason']
        require(decision in ('approve', 'reject') and obj['confirmed'] is True, '需要明确确认审核决定。')
        require(isinstance(reason, str) and 0 < len(reason) <= 500 and reason.strip() and
                reason.isprintable() and not reason.strip().startswith('--'), '请填写 1–500 字的单行理由，不能以 -- 开头。')
        require(isinstance(obj['ticket'], str) and obj['ticket'].isascii(), STALE, 409)
        try:
            require(token.loads(obj['ticket'], max_age=900) == identity, STALE, 409)
        except BadData:
            raise Problem(STALE, 409)
        saved = invoke(user, decision, *args, '--reason', reason.strip())
        expected = 'active' if decision == 'approve' else 'archived'
        require(isinstance(saved, dict) and saved.get('key') == key and saved.get('version') == version + 1
                and saved.get('lifecycle') == expected, UNAVAILABLE, 503)
        return jsonify(item=saved)
