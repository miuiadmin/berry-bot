"""Read-only preflight for Berry Core maintenance. Counts only, never prints prompts or credentials."""
import argparse
import json
from pathlib import Path
import sqlite3
import sys
import time


def inspect(db, now):
    db.execute('PRAGMA query_only=ON')
    db.execute('BEGIN')
    try:
        queries = {
            'open_turns': 'SELECT COUNT(*) FROM session_turns WHERE ended_at IS NULL',
            'pending_commands': "SELECT COUNT(*) FROM command_ledger WHERE state='pending'",
            'pending_permissions': """SELECT COUNT(*) FROM sessions s, json_each(s.agent_state, '$.requests')
                                      WHERE s.agent_state IS NOT NULL""",
            'jobs_with_heartbeat': """SELECT COUNT(*) FROM session_jobs
                                    WHERE status='running' AND heartbeat_at>=:now-120000""",
            'recent_due_messages': """SELECT COUNT(*) FROM messages WHERE local_id IS NOT NULL AND invoked_at IS NULL
                                      AND created_at>=:now-120000 AND (scheduled_at IS NULL OR scheduled_at<=:now)""",
        }
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_creation_receipts'").fetchone():
            queries['pending_creations'] = "SELECT COUNT(*) FROM session_creation_receipts WHERE state='pending'"
        return {name: db.execute(query, {'now': now}).fetchone()[0] for name, query in queries.items()}
    finally:
        db.rollback()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    args = parser.parse_args()
    try:
        db = sqlite3.connect(args.database.resolve(strict=True).as_uri() + '?mode=ro', uri=True, timeout=2)
        try:
            counts = inspect(db, int(time.time()*1000))
        finally:
            db.close()
    except (sqlite3.Error, OSError) as error:
        print(json.dumps({'status': 'unavailable', 'error': type(error).__name__}))
        return 2
    busy = any(counts.values())
    print(json.dumps({'status': 'defer' if busy else 'quiet_snapshot', 'counts': counts}))
    return 1 if busy else 0


if __name__ == '__main__':
    sys.exit(main())
