import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp)/'fixture.db'
    def check(code):
        result = subprocess.run([sys.executable, str(Path(__file__).with_name('check-cutover.py')), str(path)],
                                capture_output=True, text=True, timeout=10)
        assert result.returncode == code, (result.returncode, result.stdout, result.stderr)
        assert 'PRIVATE_CONTENT' not in result.stdout + result.stderr
        return json.loads(result.stdout)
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
    rich = Path(tmp)/'rich.db'
    rdb = sqlite3.connect(rich)
    rdb.executescript('''CREATE TABLE session_turns(ended_at); CREATE TABLE command_ledger(state);
      CREATE TABLE sessions(agent_state, metadata, active); CREATE TABLE session_jobs(status, heartbeat_at);
      CREATE TABLE messages(local_id, invoked_at, scheduled_at, created_at);''')
    rdb.execute('INSERT INTO sessions VALUES(?,?,?)', ('{"requests":{}}', '{"codexResumePending":{"machineId":"m"},"lifecycleState":"running"}', 0))
    rdb.commit()
    rdb.close()
    fenced = subprocess.run([sys.executable, str(Path(__file__).with_name('check-cutover.py')), str(rich)],
                            capture_output=True, text=True, timeout=10)
    assert fenced.returncode == 1, (fenced.returncode, fenced.stdout, fenced.stderr)
    payload = json.loads(fenced.stdout)
    assert payload['counts']['pending_codex_resume_pending'] == 1
    assert payload['counts']['running_but_inactive'] == 1
    assert {item['kind'] for item in payload['review']} >= {'pending_codex_resume_pending', 'running_but_inactive'}
    print('PASS: absent DB, old schema, scheduled rows, six busy conditions, malformed state, fence snapshot, no writes')
