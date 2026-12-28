"""v5flash Hub: immutable revisions shared by the board and SSH clients."""
import json
import os
import sqlite3
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

BASE = Path(__file__).resolve().parent
# A trusted HTTPS reverse proxy must overwrite X-Forwarded-User and X-Forwarded-Proto.
# Never take the peer address from a request header. No defaults grant access.
BOARD_HOST = os.environ.get('V5FLASH_BOARD_HOST', '').strip()
BOARD_USER = os.environ.get('V5FLASH_BOARD_USER', '').strip()
BOARD_PROXIES = frozenset(ip.strip() for ip in os.environ.get('V5FLASH_BOARD_PROXIES', '').split(',') if ip.strip())
BOARD_USERS = frozenset({BOARD_USER}) if BOARD_USER else frozenset()
ROLES = {'lead': 'Team Leader', 'architecture': '架构设计', 'research': '技术调研',
         'development': '开发实现', 'testing': '测试验证', 'review': '代码审查', 'knowledge': '知识管理'}
FIELDS = {'kind', 'title', 'body', 'status', 'owner', 'task_id', 'source', 'evidence', 'actor'}
LIMITS = {'title': 120, 'body': 16000, 'source': 500, 'evidence': 4000}
SCHEMA = '''
CREATE TABLE IF NOT EXISTS revisions(
  seq INTEGER PRIMARY KEY, id INTEGER NOT NULL, version INTEGER NOT NULL,
  data TEXT NOT NULL, UNIQUE(id,version)
);
CREATE TABLE IF NOT EXISTS cursors(role TEXT PRIMARY KEY, seq INTEGER NOT NULL);
'''


class Problem(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def require(condition, message, status=400):
    if not condition:
        raise Problem(message, status)


def number(value, minimum=1):
    require(type(value) is int and minimum <= value < 2**53, '编号、序号或版本无效')
    return value


def summary(item):
    return {k: item[k] for k in ('id', 'version', 'kind', 'owner', 'title', 'status', 'actor', 'task_id')}


def event(row):
    item = json.loads(row[1])
    return dict(summary(item), seq=row[0], at=item['updated_at'])


def get(db, ident, version=None):
    number(ident)
    if version is None:
        row = db.execute('SELECT data FROM revisions WHERE id=? ORDER BY version DESC LIMIT 1', (ident,)).fetchone()
    else:
        row = db.execute('SELECT data FROM revisions WHERE id=? AND version=?', (ident, number(version))).fetchone()
    require(row, '记录或版本不存在', 404)
    return json.loads(row[0])


def save(db, payload, ident=None):
    require(isinstance(payload, dict), '需要 JSON 对象')
    actor = payload.get('actor')
    require(actor in tuple(ROLES), '请选择操作角色')
    if ident is None:
        require(not set(payload) - FIELDS, '未知字段')
        ident = db.execute('SELECT coalesce(max(id),0)+1 FROM revisions').fetchone()[0]
        item = dict(id=ident, version=1, body='', evidence='', source='', task_id=None,
                    status='todo' if payload.get('kind') == 'task' else 'published')
    else:
        item = get(db, ident)
        require(not set(payload) - FIELDS - {'version'}, '未知字段')
        require(number(payload.get('version')) == item['version'], '版本冲突，请重新读取记录再合并修改', 409)
        require(payload.get('kind', item['kind']) == item['kind'], '不能更改记录类型')
    item.update(payload)
    if 'version' in payload:
        item['version'] += 1
    require(item.get('owner') in tuple(ROLES), '请选择负责或接收角色')
    kind = item.get('kind')
    require(kind in ('task', 'note', 'handoff', 'decision'), '记录类型无效')
    for key, limit in LIMITS.items():
        val = item.get(key)
        require(isinstance(val, str) and len(val) <= limit and '\x00' not in val, '%s 需为文本，最多 %d 字' % (key, limit))
        try:
            val.encode('utf-8')
        except UnicodeError:
            raise Problem('文本编码无效')
        item[key] = val.strip()
    require(item['title'] and '\n' not in item['title'] and '\r' not in item['title'], '请填写单行标题')
    if kind == 'task':
        require(item['task_id'] is None, '任务不能关联自身或其他任务')
        require(item['status'] in ('todo', 'doing', 'review', 'done', 'blocked'), '任务状态无效')
        if item['status'] in ('review', 'done'):
            require(item['evidence'], '送审或完成需要提供验证证据')
        if item['status'] == 'blocked':
            require(item['body'], '请说明阻塞原因')
    else:
        require(item['status'] == 'published' and item['body'] and item['source'], '知识、交接和决策需要正文和来源')
        if item['task_id'] is not None:
            require(get(db, item['task_id'])['kind'] == 'task', '关联编号必须指向任务')
    item['updated_at'] = datetime.now(timezone.utc).isoformat(timespec='seconds')
    db.execute('INSERT INTO revisions(id,version,data) VALUES(?,?,?)',
               (ident, item['version'], json.dumps(item, ensure_ascii=False)))
    return item


class Store:
    def __init__(self, path):
        self.path = Path(path)

    @contextmanager
    def transaction(self, write=False):
        db = sqlite3.connect(str(self.path / 'hub.sqlite'), timeout=8, isolation_level=None)
        try:
            db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
            yield db
            db.commit()
        finally:
            db.close()

    def setup(self, seed=()):
        self.path.mkdir(mode=0o700, parents=True, exist_ok=True)
        with self.transaction(True) as db:
            for statement in SCHEMA.strip().split(';'):
                if statement.strip():
                    db.execute(statement)
            if not db.execute('SELECT 1 FROM revisions LIMIT 1').fetchone():
                for payload in seed:
                    save(db, payload)

    def rpc(self, cmd, **params):
        with self.transaction(cmd in ('create', 'update', 'ack')) as db:
            if cmd == 'create':
                return save(db, params['item'])
            if cmd == 'update':
                return save(db, params['item'], number(params['id']))
            if cmd == 'get':
                return get(db, params['id'], params.get('version'))
            if cmd == 'history':
                return [event(r) for r in db.execute('SELECT seq,data FROM revisions WHERE id=? ORDER BY version DESC', (number(params['id']),))]
            seq = db.execute('SELECT coalesce(max(seq),0) FROM revisions').fetchone()[0]
            if cmd in ('sync', 'ack'):
                role = params.get('role')
                require(role in tuple(ROLES), '角色无效')
                row = db.execute('SELECT seq FROM cursors WHERE role=?', (role,)).fetchone()
                cursor = row[0] if row else 0
                if cmd == 'ack':
                    target = number(params['seq'], 0)
                    require(cursor <= target <= seq, '不能回退或确认未来变更', 409)
                    db.execute('INSERT OR REPLACE INTO cursors VALUES(?,?)', (role, target))
                    return dict(role=role, acknowledged=target)
            items = [json.loads(r[0]) for r in db.execute(
                'SELECT data FROM revisions WHERE seq IN (SELECT max(seq) FROM revisions GROUP BY id) ORDER BY seq DESC')]
            if cmd == 'state':
                events = [event(r) for r in db.execute('SELECT seq,data FROM revisions ORDER BY seq DESC LIMIT 80')]
                return dict(seq=seq, roles=ROLES, items=items, events=events)
            if cmd == 'sync':
                start = number(params.get('since', cursor), 0)
                require(start <= seq, '起始序号大于当前序号')
                changes = [event(r) for r in db.execute('SELECT seq,data FROM revisions WHERE seq>? ORDER BY seq LIMIT 100', (start,))]
                until = changes[-1]['seq'] if changes else start
                active = [summary(i) for i in items if i['kind'] == 'task' and i['status'] != 'done'
                          and (i['owner'] == role or role == 'lead')]
                return dict(role=role, cursor=cursor, through=until, latest=seq, more=until < seq, tasks=active, changes=changes)
            if cmd == 'list':
                term = params.get('query', '').casefold()
                return [summary(i) for i in items if all(not params.get(k) or i[k] == params[k] for k in ('owner','kind','status','task_id'))
                        and any(term in i[k].casefold() for k in LIMITS)]
            raise Problem('未知操作')


def create_app(store=None):
    store = store or Store(os.environ['HUB_DATA'])
    app = Flask(__name__, static_folder=None)
    app.config['MAX_CONTENT_LENGTH'] = 256 * 1024

    @app.before_request
    def auth():
        if not request.path.startswith('/api/'):
            return
        headers = request.headers
        require(BOARD_HOST and request.remote_addr in BOARD_PROXIES and request.host == BOARD_HOST
                and headers.get('X-Forwarded-Proto') == 'https',
                '请从受信任的 HTTPS 网关访问。', 403)
        user = headers.get('X-Forwarded-User')
        require(user, '公司登录已失效，请重新登录。', 401)
        require(user in BOARD_USERS, '当前 SSO 账号未获看板授权。', 403)
        require(headers.get('X-V5flash-Client') == 'board', '请刷新看板页面。', 403)
        if request.method not in ('GET', 'HEAD'):
            require(headers.get('Origin') == 'https://' + BOARD_HOST and request.is_json,
                    '请求来源或格式无效。', 403)

    @app.after_request
    def security(response):
        response.headers.update({'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
            'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"})
        return response

    @app.errorhandler(Problem)
    def problem(e):
        return jsonify(error=str(e)), e.status

    @app.errorhandler(HTTPException)
    def http_error(e):
        return jsonify(error=e.name), e.code

    @app.errorhandler(sqlite3.Error)
    def storage_error(e):
        return jsonify(error='数据库忙或不可用，请刷新确认后再试'), 503

    @app.get('/')
    @app.get('/<name>')
    def static_file(name='index.html'):
        require(name in ('index.html','style.css','app.js'), 'Not Found', 404)
        return send_from_directory(str(BASE / 'web'), name)

    @app.get('/healthz')
    def health():
        with store.transaction() as db:
            db.execute('SELECT 1 FROM revisions LIMIT 1').fetchone()
        return jsonify(ok=True, service='v5flash-hub')

    @app.get('/api/state')
    def state():
        return jsonify(store.rpc('state'))

    @app.post('/api/items')
    @app.post('/api/items/<int:ident>')
    def mutate(ident=None):
        return jsonify(store.rpc('create' if ident is None else 'update', id=ident, item=request.get_json()))

    # Register only in the Web process. No new operation in Store.rpc or team.py.
    from board_review import register
    register(app, store.path)
    return app


if __name__ == '__main__':
    os.umask(0o077)
    store = Store(os.environ['HUB_DATA'])
    command = sys.argv[1]
    if command == 'init':
        store.setup()
    elif command == 'rpc':
        try:
            print(json.dumps(store.rpc(**json.load(sys.stdin)), ensure_ascii=False))
        except Problem as error:
            sys.exit('%s: %s' % (error.status, error))
    elif command == 'backup':
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
        target = store.path / ('backup-' + stamp + '.sqlite')
        dst = sqlite3.connect(str(target))
        with store.transaction() as src:
            src.backup(dst)
        dst.close()
        print(target.name)
    else:
        sys.exit('unknown command')
