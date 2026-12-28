"""Real review subprocesses against an isolated Hub. No production data or network."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE / 'app'), str(HERE / 'memory-v1')]
PEER = '192.0.2.11'
USER = 'board-owner'
with patch.dict(os.environ, V5FLASH_BOARD_HOST='board.example.test',
                V5FLASH_BOARD_PROXIES=PEER, V5FLASH_BOARD_USER=USER):
    import hub
    import board_review as br
from memory import store, recovery, dispatch

HEADERS = {'Host': hub.BOARD_HOST, 'Origin': 'https://' + hub.BOARD_HOST, 'Referer': br.BOARD,
           'X-Forwarded-User': USER, 'X-Forwarded-Proto': 'https', 'X-V5flash-Client': 'board'}
REF = dict(key='development:task-1-v1', version=1)
REASON = '已核对测试证据'


class Board(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        (base/'app').mkdir()
        shutil.copyfile(HERE/'app/hub.py', base/'app/hub.py')
        shutil.copytree(HERE/'memory-v1', base/'memory-v1')
        self.cli = base/'memory-v1/review.py'
        self.data = base/'data'
        self.hub = hub.Store(self.data)
        self.hub.setup([dict(kind='task', owner=role, actor='lead', title='batch-size test')
                        for role in ('development', 'testing')])
        (self.data/'hub.sqlite').chmod(0o600)
        self.key = self.data/'board-review.key'
        self.key.write_bytes(os.urandom(32))
        self.key.chmod(0o600)
        self.item = dict(kind='experience', owner='development', scope='project', task_id=1,
                         lifecycle='draft', confidence='proposed', topics=['batch-size'],
                         source=['hub:task:1@1', 'checkpoint:1:development@1'],
                         title='批处理前先验证数据边界', applicability='同一版本的离线数据集',
                         body='先对照小样本验证边界，再扩大批次。\n<img src=x onerror=alert(1)>\u202e')
        with self.hub.transaction(True) as db:
            store.migrate(db)
            checkpoint = dict(objective='test', next_action='continue', constraints=[], completed=[], artifacts=['evidence'])
            recovery.checkpoint(db, 'checkpoint.save', dict(role='development', task_id=1,
                                task_version=1, version=0, item=checkpoint), hub.get)
            store.save(db, REF['key'], 0, 'development', self.item, hub.ROLES)
        root = patch.object(br, 'ROOT', base)
        root.start()
        self.addCleanup(root.stop)
        self.app = hub.create_app(self.hub)
        self.before = self.hub_snapshot()

    def hub_snapshot(self):
        with self.hub.transaction() as db:
            return [db.execute('select * from '+table+' order by rowid').fetchall()
                    for table in ('revisions', 'cursors', 'checkpoints_v1')]

    def review(self, *args, status=200):
        proc = subprocess.run([sys.executable, '-IB', str(self.cli), *args], capture_output=True, timeout=12)
        reply = json.loads(proc.stdout)
        self.assertEqual(reply.get('status', 200), status)
        self.assertEqual(reply['ok'], status == 200)
        return reply.get('result')

    def context(self, role):
        with self.hub.transaction() as db:
            return dispatch(db, 'context', dict(role=role, task_id=2), hub.ROLES, hub.get, hub.Problem)['context']

    def post(self, action, payload, status=200, headers=None, peer=PEER):
        response = self.app.test_client().post('/api/review/' + action, json=payload,
            headers=headers or HEADERS, environ_overrides={'REMOTE_ADDR': peer})
        self.assertEqual(response.status_code, status, response.json.get('error'))
        self.assertEqual(response.headers['Cache-Control'], 'no-store')
        return response.json

    def decision(self):
        return dict(REF, decision='approve', confirmed=True, reason=REASON, ticket=self.post('show', REF)['ticket'])

    def test_auth(self):
        with patch('board_review.invoke') as invoke, patch.object(hub, 'BOARD_USERS', {USER, 'knowledge'}):
            for change in [{'Origin': ''}, {'Referer': ''}, {'Referer': br.BOARD + 'other'},
                           {'X-Forwarded-User': 'knowledge'}, {'X-Forwarded-Proto': 'http'},
                           {'Host': 'example.org'}, {'X-V5flash-Client': 'other'}]:
                for action in ('list', 'show', 'decide'):
                    self.post(action, {}, 403, dict(HEADERS, **change))
            self.post('show', REF, 401, dict(HEADERS, **{'X-Forwarded-User': ''}))
            self.post('decide', {}, 403, dict(HEADERS, **{'X-Forwarded-For': PEER}), '127.0.0.1')
            self.post('approve', {}, 404)
            self.assertEqual(self.app.test_client().get('/api/review/decide', headers=HEADERS,
                environ_overrides={'REMOTE_ADDR': PEER}).status_code, 405)
            invoke.assert_not_called()

    def test_strict_input(self):
        valid = self.decision()
        for extra in [dict(actor='lead'), dict(board_user=USER), dict(confirmed=1), dict(version=True),
                      dict(reason=' '), dict(reason='--x'), dict(reason='\n'), dict(reason='字'*501),
                      dict(key='--help'), dict(decision='publish'), dict(key=['x']), dict(decision=None)]:
            self.post('decide', {**valid, **extra}, 400)
        for extra in [dict(ticket='invalid'), dict(version=2), dict(key='testing:task-1-v1')]:
            self.post('decide', {**valid, **extra}, 409)
        with patch('itsdangerous.timed.TimestampSigner.get_timestamp', return_value=123):
            old = self.decision()
        self.post('decide', old, 409)
        res = self.app.test_client().post('/api/review/show', data='{"key":"a","key":"b","version":1}',
             content_type='application/json', headers=HEADERS, environ_overrides={'REMOTE_ADDR': PEER})
        self.assertEqual(res.status_code, 400)
        self.post('list', dict(padding='x'*9000), 413)
        self.assertEqual(self.review('list')[0]['version'], 1)

    def test_approval(self):
        summary, = self.post('list', {})['items']
        self.assertEqual(summary['title'], self.item['title'])
        self.assertNotIn('body', summary)
        self.assertNotIn('artifacts', summary)
        self.assertNotIn('title', self.review('list')[0])
        self.assertNotIn(summary['title'], str(self.hub.rpc('state')))
        self.assertEqual(self.post('show', REF)['item']['artifacts'], ['evidence'])
        self.assertFalse(self.context('testing'))
        valid = self.decision()
        self.assertEqual(self.post('decide', valid)['item']['confidence'], 'verified')
        self.assertEqual(self.context('testing')[0]['key'], REF['key'])
        self.assertFalse(self.context('review'))
        self.post('decide', valid, 409)
        self.assertFalse(self.post('list', {})['items'])
        self.assertEqual(self.hub_snapshot(), self.before)
        audit = (self.data/'memory-audit.jsonl').read_text()
        self.assertNotIn(REASON, audit)
        self.assertNotIn(valid['ticket'], audit)
        events = [e['level'] for e in map(json.loads, audit.splitlines()) if e['cmd']=='review.approve' and e['status']==200]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]['board_user'], USER)
        self.assertEqual(events[0]['reason_sha256'], hashlib.sha256(REASON.encode()).hexdigest())

    def test_rejection_and_cli_conflict(self):
        old = self.decision()
        with self.hub.transaction(True) as db:
            store.save(db, REF['key'], 1, 'development', dict(self.item, body='new'), hub.ROLES)
        self.post('decide', old, 409)
        ticket = self.post('show', dict(REF, version=2))['ticket']
        reject = dict(old, version=2, ticket=ticket, decision='reject')
        self.assertEqual(self.post('decide', reject)['item']['lifecycle'], 'archived')
        self.review('approve', REF['key'], '--version', '2', '--reason', 'fixture', status=409)
        self.assertFalse(self.review('list'))
        self.assertFalse(self.context('testing'))

    def test_double_click(self):
        valid = self.decision()
        def commit(decision):
            return self.app.test_client().post('/api/review/decide', json=dict(valid, decision=decision),
                headers=HEADERS, environ_overrides={'REMOTE_ADDR': PEER}).status_code
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(commit, ('approve','reject'))), [200,409])

    def test_fail_closed(self):
        valid = self.decision()
        with patch.object(br.subprocess, 'run', side_effect=subprocess.TimeoutExpired('private',12)) as proc:
            self.assertNotIn('private', str(self.post('decide',valid,503)))
            proc.assert_called_once()
        (self.data/'memory-disabled').touch()
        self.post('decide',valid,503)
        self.key.chmod(0o644)
        self.post('list',{},503)
        self.assertEqual(self.app.test_client().get('/healthz').status_code,200)
        self.assertEqual(self.hub_snapshot(), self.before)
