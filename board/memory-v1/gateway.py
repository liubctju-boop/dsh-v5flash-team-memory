"""A separate, per-invocation SSH gateway. The original Hub never imports this code."""
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
from contextlib import closing, contextmanager
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parent
DATA = ROOT.parent / 'data'
DB = DATA / 'hub.sqlite'
POLICY = DATA / 'memory-grants.json'
sys.path[:0] = [str(ROOT), str(ROOT.parent/'app')]
from hub import ROLES, Problem, get, require
from memory import dispatch, migrate
from memory.store import dump, in_scope, latest, read, valid_key


FIELDS = {
    'context': {'task_id','mode','query','explain'},
    'resume': {'task_id','query','explain'},
    'checkpoint.get': {'task_id','version'},
    'checkpoint.save': {'task_id','version','task_version','item'},
    'memory.get': {'key','version'},
    'memory.history': {'key'},
    'memory.list': {'owner','lifecycle'},
    'memory.save': {'key','version','item'},
}
LEVELS = ('off','read','checkpoint','draft')


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), 'duplicate field')
    return dict(pairs)


def request():
    raw = sys.stdin.buffer.read(131073)
    require(len(raw) <= 131072, 'too large', 413)
    value = json.loads(raw.decode('utf-8'),object_pairs_hook=unique)
    require(isinstance(value,dict), 'expected object')
    return value


@contextmanager
def lock(admin):
    require(DATA.resolve() == DATA and DATA.stat().st_uid == os.getuid() and
            DATA.stat().st_mode & 0o077 == 0, 'unsafe directory', 503)
    with (DATA/'memory-control.lock').open('ab') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX if admin else fcntl.LOCK_SH)
        yield


def audit(cmd, role, status, level=None):
    row = dict(at=datetime.now(timezone.utc).isoformat(),cmd=cmd,role=role,status=status,level=level)
    with (DATA/'memory-audit.jsonl').open('ab',buffering=0) as stream:
        stream.write((dump(row)+'\n').encode())


def validate(grants):
    require(isinstance(grants,dict) and set(grants) <= set(ROLES), 'bad policy',503)
    for role,g in grants.items():
        require(isinstance(g,dict) and set(g)=={'session','digest','level'} and
                isinstance(g['session'],str) and re.fullmatch('session-[a-z0-9-]{8,80}',g['session']) and
                isinstance(g['digest'],str) and re.fullmatch('[a-f0-9]{64}',g['digest']) and
                g['level'] in LEVELS, 'bad policy',503)
    for field in ('session','digest'):
        require(len({g[field] for g in grants.values()})==len(grants),'ambiguous binding',409)
    return grants


def policy():
    if not POLICY.exists():
        return {}
    require(not POLICY.is_symlink() and POLICY.stat().st_uid == os.getuid() and
            POLICY.stat().st_mode & 0o077 == 0, 'unsafe policy',503)
    return validate(json.loads(POLICY.read_bytes(),object_pairs_hook=unique))


def persist(grants):
    content = dump(validate(grants))
    with tempfile.NamedTemporaryFile(dir=DATA, prefix='memory-grants-',delete=False) as out:
        out.write(content.encode())
        out.flush()
        os.fsync(out.fileno())
    if POLICY.exists():
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
        os.link(POLICY, DATA/('memory-grants.bak-'+stamp),follow_symlinks=False)
    os.replace(out.name, POLICY)


@contextmanager
def transaction(write=False):
    require(DB.resolve()==DB and DB.is_file(), 'missing database',503)
    uri = DB.as_uri()+('?mode=rw' if write else '?mode=ro')
    with closing(sqlite3.connect(uri,uri=True,isolation_level=None,timeout=5)) as db:
        if not write:
            db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        yield db
        db.commit()


def migrated(db):
    expected = {'memory_v1': (['seq','key','version','data'], ['key','version']),
                'checkpoints_v1': (['task_id','role','version','data'], ['task_id','role','version'])}
    for table,(columns,key) in expected.items():
        info = list(db.execute('PRAGMA table_info('+table+')'))
        if [r[1] for r in info]!=columns:
            return False
        if table=='memory_v1' and (info[0][2].upper()!='INTEGER' or info[0][5]!=1):
            return False
        indices = [r[1] for r in db.execute('PRAGMA index_list('+table+')') if r[2] and not r[4]]
        if not any([r[0] for r in db.execute('select name from pragma_index_info(?) order by seqno',(i,))]==key for i in indices):
            return False
    return not db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('memory_v1','checkpoints_v1')").fetchone()


def admin(args,entry):
    if args == ['off']:
        persist({})  # revoke even if the old policy is unreadable
        return {'active':0}
    grants = policy()
    if args == ['status']:
        with transaction() as db:
            return dict(migrated=migrated(db),levels={r:g['level'] for r,g in grants.items()})
    if args == ['migrate']:
        require(all(g['level']=='off' for g in grants.values()),'disable first',409)
        with transaction(True) as db:
            db.execute('select role,seq from cursors limit 0')
            migrate(db)
            require(migrated(db) and db.execute('pragma integrity_check').fetchall()==[('ok',)],'invalid schema',409)
        return {'migrated':True}
    if len(args)==2 and args[0]=='bind' and args[1] in ROLES:
        role = args[1]
        require(set(entry)=={'role','session','digest'} and entry.pop('role')==role,'wrong binding')
        require(role not in grants or grants[role]['level']=='off','disable first',409)
        grants[role] = dict(entry,level='off')
    elif len(args)==3 and args[0]=='level' and args[1] in grants and args[2] in LEVELS:
        _,role,level = args
        if level != 'off':
            with transaction() as db:
                require(migrated(db),'migrate first',409)
            require(LEVELS.index(level) <= LEVELS.index(grants[role]['level'])+1,'advance one level at a time',409)
        grants[role]['level'] = level
    else:
        raise Problem('unknown management action')
    persist(grants)
    return dict(role=role,level=grants[role]['level'])


def authenticate(p):
    sid, token = p.pop('session',None), p.pop('token',None)
    require(isinstance(token,str) and re.fullmatch('[a-f0-9]{64}',token),'denied',403)
    digest = hashlib.sha256(token.encode()).hexdigest()
    for role,grant in policy().items():
        if grant['session']==sid and hmac.compare_digest(grant['digest'],digest) and grant['level']!='off':
            return role,grant['level']
    raise Problem('denied',403)


def visible(row,role):
    if row and row['owner']==role and row['actor']==role and row['lifecycle']=='draft':
        return True
    if row and role=='review' and row['actor']=='development':
        return False
    if not row or not in_scope(row,role,row.get('task_id'),role=='review'):
        return False
    return row['owner']==role or row['lifecycle']=='active'


def invoke(cmd, p, role, level):
    require(set(p)<=FIELDS[cmd], 'unexpected parameter')
    write = cmd.endswith('.save')
    if write:
        require(level=='draft' or (level=='checkpoint' and cmd=='checkpoint.save'),'read only',403)
    if 'task_id' in p:
        require(type(p['task_id']) is int and 0<p['task_id']<2**53, 'invalid task')
    if 'explain' in p:
        require(type(p['explain']) is bool, 'invalid explain')
    if cmd.startswith('memory.') and cmd!='memory.list':
        require(valid_key(p.get('key')),'invalid key')
    p['role'] = role
    with transaction(write) as db:
        require(migrated(db),'migrate first',409)
        if cmd=='memory.save':
            item = p.get('item')
            # Draft writers cannot modify approved knowledge, references or a different role's key.
            require(isinstance(item,dict) and item.get('owner')==role and
                    item.get('lifecycle')=='draft' and item.get('confidence')=='proposed' and
                    item.get('kind') in ('note','experience') and 'links' not in item and
                    p['key'].startswith(role+':'),'drafts only',403)
            old = read(db,p['key'])
            require(not old or (old['owner']==role and old['lifecycle']=='draft' and
                    old.get('scope','project')==item.get('scope','project')), 'protected record',403)
        if cmd=='memory.list':
            keys = {r['key'] for r in latest(db) if visible(r,role)}
        if cmd in ('memory.get','memory.history'):
            require(visible(read(db,p['key']),role), 'not found',404)
        result = dispatch(db,cmd,p,ROLES,get,Problem)
        if cmd=='memory.list':
            result = [r for r in result if r['key'] in keys]
        elif cmd=='memory.history':
            result = [r for r in result if visible(r,role)]
        elif cmd=='memory.get':
            require(visible(result,role),'not found',404)
        if write:
            audit(cmd,role,'before-commit',level)
        return result


def main(args):
    os.umask(0o077)
    rpc = args==['rpc']
    cmd, role, level = 'invalid',None,None
    # A slow or disconnected peer must not hold the shutdown barrier during I/O.
    try:
        payload = request() if rpc or args[:1]==['bind'] else None
    except (Problem,ValueError,RecursionError) as exc:
        status = getattr(exc,'status',400)
        with lock(False):
            audit(cmd,role,status)
        print(dump(dict(ok=False,status=status,error='invalid request')))
        return 0 if rpc else 1
    with lock(not rpc):
        try:
            require(not os.path.lexists(DATA/'memory-disabled'), 'rolled back',403)
            if rpc:
                p = payload
                role,level = authenticate(p)
                name = p.pop('cmd',None)
                require(isinstance(name,str) and name in FIELDS,'unsupported command',403)
                cmd = name
                result = invoke(cmd,p,role,level)
            else:
                require(args and args[0] in ('bind','off','status','migrate','level'),'unknown operation')
                cmd = args[0]
                result = admin(args,payload)
                role,level = result.get('role'),result.get('level')
            audit(cmd,role,200,level)
            reply = dict(ok=True,result=result)
        except (Problem,ValueError,TypeError,RecursionError,sqlite3.Error,OSError) as exc:
            status = getattr(exc,'status',503 if isinstance(exc,(sqlite3.Error,OSError)) else 400)
            audit(cmd,role,status,level)
            reply = dict(ok=False,status=status,error='request rejected; verify state before retry')
    print(dump(reply))
    return 0 if rpc or reply['ok'] else 1


if __name__=='__main__':
    sys.exit(main(sys.argv[1:]))
