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
    db.execute('CREATE TABLE session_creation_receipts(state)')
    db.execute("INSERT INTO session_creation_receipts VALUES('pending')")
    db.commit()
    before = path.read_bytes()
    result = check(1)
    assert result['status'] == 'defer' and list(result['counts'].values()) == [1]*6
    assert path.read_bytes() == before
    db.execute("INSERT INTO sessions VALUES('bad-json')")
    db.commit()
    check(2)
    db.close()
    print('PASS: absent DB, old schema, scheduled rows, six busy conditions, malformed state, no writes')
