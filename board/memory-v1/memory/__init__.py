"""Hub extension; only an explicit migration creates tables. No event/ack side effects."""
from .store import MemoryError, migrate, memories


def dispatch(db, cmd, params, roles, get, problem):
    try:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_v1'").fetchone():
            raise MemoryError('记忆库未迁移，不能使用新接口', 409)
        if params.get('role') not in tuple(roles):
            raise MemoryError('未知角色')
        if cmd.startswith('memory.'):
            return memories(db, cmd, params, roles)
        from .recovery import checkpoint
        if cmd.startswith('checkpoint.'):
            return checkpoint(db, cmd, params, get)
        from .context import pack
        return pack(db, cmd, params, get)
    except MemoryError as exc:
        raise problem(str(exc), exc.status) from exc
