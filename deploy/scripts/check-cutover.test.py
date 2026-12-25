import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time

SCRIPT = Path(__file__).with_name('check-cutover.py')


def run_check(path, code):
    result = subprocess.run([sys.executable, str(SCRIPT), str(path)],
                            capture_output=True, text=True, timeout=10)
    assert result.returncode == code, (result.returncode, result.stdout, result.stderr)
    assert 'PRIVATE_CONTENT' not in result.stdout + result.stderr
    return json.loads(result.stdout)


def reset_sessions(db, rows):
    db.execute('DELETE FROM sessions')
    db.executemany('INSERT INTO sessions VALUES(?,?,?)', rows)
    db.commit()


with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)/'fixture.db'

    def check(code):
        return run_check(path, code)

    check(2)
    assert not path.exists()
    db = sqlite3.connect(path)
    db.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE command_ledger(state);
      CREATE TABLE sessions(agent_state); CREATE TABLE session_jobs(status, heartbeat_at);
      CREATE TABLE messages(local_id, invoked_at, scheduled_at, created_at);''')
    assert check(0)['status'] == 'quiet_snapshot'
    db.execute('DROP TABLE command_ledger')
    db.commit()
    assert check(0)['status'] == 'quiet_snapshot'
    db.execute('CREATE TABLE command_ledger(unexpected)')
    db.commit()
    check(2)
    db.execute('DROP TABLE command_ledger')
    db.execute('CREATE TABLE command_ledger(state)')
    db.commit()
    now = int(time.time()*1000)
    db.execute('INSERT INTO messages VALUES(?,NULL,?,?)', ('later', now+60000, now))
    db.execute('INSERT INTO sessions VALUES(?)', ('{"requests":{}}',))
    db.commit()
    check(0)
    db.execute('CREATE TABLE session_creation_receipts(state)')
    for table, kind, success in [('command_ledger', 'commands', 'completed'), ('session_creation_receipts', 'creations', 'success')]:
        for unknown in ['unknown', 'new-wire-state', None]:
            db.execute(f'INSERT INTO {table} VALUES(?)', (unknown,))
            db.commit()
            flagged = check(1)
            assert flagged['counts']['unresolved_' + kind] == 1
            assert len(flagged['review']) == 1 and flagged['review'][0]['owner']
            db.execute(f'DELETE FROM {table}')
        db.executemany(f'INSERT INTO {table} VALUES(?)', [(success,), ('failed',)])
        db.commit()
        assert not check(0)['review']
    # Time alone never confirms that a due message was consumed.
    db.execute('INSERT INTO messages VALUES(?,NULL,NULL,?)', ('old', now-86400000))
    db.commit()
    assert check(1)['counts']['due_messages'] == 1
    db.execute('UPDATE messages SET invoked_at=? WHERE local_id=?', (now, 'old'))
    db.commit()
    check(0)
    db.execute('INSERT INTO sessions VALUES(?)', ('{"requests":{"old":"PRIVATE_CONTENT"}}',))
    db.execute('INSERT INTO messages VALUES(?,NULL,NULL,?)', ('now', now))
    db.execute('INSERT INTO session_turns VALUES(NULL)')
    db.execute("INSERT INTO command_ledger VALUES('pending')")
    db.execute("INSERT INTO session_jobs VALUES('running',?)", (now,))
    db.execute("INSERT INTO session_creation_receipts VALUES('pending')")
    db.commit()
    before = path.read_bytes()
    result = check(1)
    assert result['status'] == 'defer' and sorted(result['counts'].values()) == [0,0]+[1]*6 and len(result['review']) == 6
    assert path.read_bytes() == before
    db.execute("INSERT INTO sessions VALUES('bad-json')")
    db.commit()
    check(2)
    db.close()

    # Schema with metadata but without active must stay inspectable too.
    mid = Path(tmp)/'no-active.db'
    mdb = sqlite3.connect(mid)
    mdb.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE command_ledger(state);
      CREATE TABLE sessions(agent_state, metadata); CREATE TABLE session_jobs(status, heartbeat_at);
      CREATE TABLE messages(local_id, invoked_at, scheduled_at, created_at);''')
    mdb.execute('INSERT INTO sessions VALUES(?,?)', ('{"requests":{}}', '{"lifecycleState":"running"}'))
    mdb.commit()
    assert run_check(mid, 0)['counts']['pending_codex_resume_pending'] == 0
    mdb.execute('INSERT INTO sessions VALUES(?,?)',
                ('{"requests":{}}', '{"codexResumePending":{"machineId":"m"}}'))
    mdb.commit()
    assert run_check(mid, 1)['counts']['pending_codex_resume_pending'] == 1
    mdb.close()

    # A schema with active but no metadata must also stay inspectable.
    no_meta = Path(tmp)/'no-metadata.db'
    nmdb = sqlite3.connect(no_meta)
    nmdb.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE command_ledger(state);
      CREATE TABLE sessions(agent_state, active); CREATE TABLE session_jobs(status, heartbeat_at);
      CREATE TABLE messages(local_id, invoked_at, scheduled_at, created_at);''')
    nmdb.execute('INSERT INTO sessions VALUES(?,?)', ('{"requests":{}}', 1))
    nmdb.commit()
    assert run_check(no_meta, 0)['status'] == 'quiet_snapshot'
    nmdb.close()

    rich = Path(tmp)/'rich.db'
    rdb = sqlite3.connect(rich)
    rdb.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE command_ledger(state);
      CREATE TABLE sessions(agent_state, metadata, active); CREATE TABLE session_jobs(status, heartbeat_at);
      CREATE TABLE messages(local_id, invoked_at, scheduled_at, created_at);''')

    pending_cases = [
        ('codex_resume_pending', {'codexResumePending': {'machineId': 'm', 'nativeSessionId': 'n'}}),
        ('codex_archived_fork', {'codexArchivedFork': {'operationId': 'o', 'childSessionId': 'c'}}),
        ('pi_resume_attempt', {'piResumeAttempt': {'state': 'resuming', 'machineId': 'm'}}),
        ('pty_resume_attempt', {'ptyResumeAttempt': {'state': 'resuming', 'machineId': 'm'}}),
        ('dsh_fork_pending', {'dshForkPending': 'native-dsh'}),
        ('opencode_fork_pending', {'opencodeForkPending': True}),
        ('opencode_rewind_pending', {'opencodeRewind': {'phase': 'reserved'}}),
    ]
    for key, metadata in pending_cases:
        raw = json.dumps(metadata)
        reset_sessions(rdb, [('{"requests":{}}', raw, 0)])
        payload = run_check(rich, 1)
        assert payload['status'] == 'defer'
        assert payload['counts']['pending_' + key] == 1, (key, payload['counts'])
        assert {item['kind'] for item in payload['review']} == {'pending_' + key}
        assert all(count == 0 for name, count in payload['counts'].items() if name != 'pending_' + key)
        # Active sessions are not counted as stranded inactive-row fences.
        reset_sessions(rdb, [('{"requests":{}}', raw, 1)])
        payload = run_check(rich, 0)
        assert payload['status'] == 'quiet_snapshot' and payload['counts']['pending_' + key] == 0

    # Terminal rewind tombstones are durable history, not pending work.
    for phase in ['committed', 'rejected']:
        reset_sessions(rdb, [('{"requests":{}}', json.dumps({'opencodeRewind': {'phase': phase}}), 0)])
        payload = run_check(rich, 0)
        assert payload['counts']['pending_opencode_rewind_pending'] == 0
    for phase in ['reserved', 'prepared', 'unknown']:
        reset_sessions(rdb, [('{"requests":{}}', json.dumps({'opencodeRewind': {'phase': phase}}), 0)])
        payload = run_check(rich, 1)
        assert payload['counts']['pending_opencode_rewind_pending'] == 1

    # A normally ended, unarchived session keeps lifecycleState=running.
    for metadata in ['{"lifecycleState":"running"}', '{"lifecycleState":"archived"}', '{}']:
        reset_sessions(rdb, [('{"requests":{}}', metadata, 0)])
        payload = run_check(rich, 0)
        assert payload['counts']['running_but_inactive'] == 0
        assert payload['counts']['archived_but_active'] == 0

    # Contradictory lifecycle states are genuine leftovers; active=1 rows are
    # excluded from the inactive-row checks (and archived+active is flagged).
    anomaly_cases = [
        ({'lifecycleState': 'archived'}, 1, 'archived_but_active', 1),
        ({'lifecycleState': 'archived', 'resumingSince': 123}, 1, 'archived_but_active', 1),
        ({'lifecycleState': 'idle'}, 0, 'running_but_inactive', 1),
        ({'lifecycleState': 'resuming'}, 0, 'running_but_inactive', 1),
        ({'lifecycleState': 'running', 'resumingSince': 123}, 0, 'running_but_inactive', 1),
        ({'lifecycleState': 'archived', 'resumingSince': 123}, 0, 'running_but_inactive', 1),
        ({'resumingSince': 123}, 0, 'running_but_inactive', 1),
        ({'lifecycleState': 'running'}, 1, None, 0),
        ({'lifecycleState': 'idle'}, 1, None, 0),
        ({'lifecycleState': 'resuming'}, 1, None, 0),
        ({'lifecycleState': 'running', 'resumingSince': 123}, 1, None, 0),
    ]
    for metadata, active, kind, expected in anomaly_cases:
        reset_sessions(rdb, [('{"requests":{}}', json.dumps(metadata), active)])
        payload = run_check(rich, 1 if kind else 0)
        assert payload['counts']['running_but_inactive'] == (expected if kind == 'running_but_inactive' else 0), (metadata, active, payload['counts'])
        assert payload['counts']['archived_but_active'] == (expected if kind == 'archived_but_active' else 0), (metadata, active, payload['counts'])
        if kind:
            assert {'kind': kind, 'owner': 'core', 'next': 'verify_session_lifecycle'} in payload['review']
            before = rich.read_bytes()
            run_check(rich, 1)
            assert rich.read_bytes() == before

    reset_sessions(rdb, [('{"requests":{"old":"PRIVATE_CONTENT"}}', '{}', 0),
                         ('{"requests":{}}', '{"codexResumePending":{"machineId":"m"},"lifecycleState":"running"}', 0)])
    payload = run_check(rich, 1)
    assert payload['counts']['pending_codex_resume_pending'] == 1
    assert payload['counts']['running_but_inactive'] == 0
    assert {item['kind'] for item in payload['review']} >= {'pending_codex_resume_pending'}

    # Malformed metadata still fails the whole snapshot as unavailable.
    reset_sessions(rdb, [('{"requests":{}}', 'bad-json', 0)])
    payload = run_check(rich, 2)
    assert payload['status'] == 'unavailable' and payload['error']
    rdb.close()

    # A `lost` row is the Core's own verdict and will not be resent: it is not due (2026-12-25 — counted, it kept
    # the hub busy forever). What a device still owes an answer for is the row waiting and the one in flight.
    lost_db = Path(tmp)/'lost.db'
    ldb = sqlite3.connect(lost_db)
    ldb.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE sessions(agent_state);
      CREATE TABLE session_jobs(status, heartbeat_at);
      CREATE TABLE messages(local_id, invoked_at, scheduled_at, created_at,
        delivery_state TEXT NOT NULL DEFAULT 'queued');''')
    for state, due in [('lost', 0), ('lost', 0), ('queued', 1), ('dispatching', 2), ('lost', 2)]:
        ldb.execute('INSERT INTO messages VALUES(?,NULL,NULL,?,?)', (state + '-row', now, state))
        ldb.commit()
        payload = run_check(lost_db, 1 if due else 0)
        assert payload['counts']['due_messages'] == due, (state, payload['counts'])
    assert {'kind': 'due_messages', 'owner': 'device', 'next': 'verify_consumption_ack'} in payload['review']
    ldb.close()
    print('PASS: absent DB, old schema, scheduled rows, six busy conditions, malformed state, fences, '
          'rewind phases, normal inactive lifecycle, lifecycle anomalies, malformed metadata, no writes, '
          'lost rows are not due')
