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
            'pending_permissions': """SELECT COUNT(*) FROM sessions s, json_each(s.agent_state, '$.requests')
                                      WHERE s.agent_state IS NOT NULL""",
            'jobs_with_heartbeat': """SELECT COUNT(*) FROM session_jobs
                                    WHERE status='running' AND heartbeat_at>=:now-120000""",
            'due_messages': """SELECT COUNT(*) FROM messages WHERE local_id IS NOT NULL AND invoked_at IS NULL
                                      AND (scheduled_at IS NULL OR scheduled_at<=:now)""",
        }
        # Durable resume/fork fences and archived-but-still-running rows are
        # exactly the state that looks quiet to turn/permission counts. Skip
        # them on pre-fence schemas so old DBs stay inspectable.
        session_columns = {row[1] for row in db.execute('PRAGMA table_info(sessions)')}
        if 'metadata' in session_columns:
            for key, field in [
                ('codex_resume_pending', 'codexResumePending'),
                ('codex_archived_fork', 'codexArchivedFork'),
                ('pi_resume_attempt', 'piResumeAttempt'),
                ('pty_resume_attempt', 'ptyResumeAttempt'),
                ('dsh_fork_pending', 'dshForkPending'),
                ('opencode_fork_pending', 'opencodeForkPending'),
                ('opencode_rewind_pending', 'opencodeRewind'),
            ]:
                queries['pending_' + key] = (
                    f"SELECT COUNT(*) FROM sessions WHERE metadata IS NOT NULL AND json_extract(metadata, '$.{field}') IS NOT NULL"
                )
        if 'active' in session_columns and 'metadata' in session_columns:
            queries['running_but_inactive'] = (
                "SELECT COUNT(*) FROM sessions WHERE active=0 AND metadata IS NOT NULL "
                "AND json_extract(metadata, '$.lifecycleState')='running'"
            )
        # Installed lazily on first claim. A new Core can have neither ledger. A
        # table with an unexpected schema must still fail the whole snapshot.
        for label, table, terminal in [('commands', 'command_ledger', 'completed'), ('creations', 'session_creation_receipts', 'success')]:
            if db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
                queries['pending_' + label] = f"SELECT COUNT(*) FROM {table} WHERE state='pending'"
                # A lost reply is not a terminal error. Preserve unfamiliar states too;
                # never discard or rewrite ledger rows to make a deployment proceed.
                queries['unresolved_' + label] = (
                    f"SELECT COUNT(*) FROM {table} WHERE state IS NULL OR state NOT IN ('pending','{terminal}','failed')"
                )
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
    actions = {
        'open_turns': ('device', 'verify_original_turn'),
        'pending_permissions': ('session_owner', 'review_original_request'),
        'jobs_with_heartbeat': ('job_owner', 'wait_for_terminal_status'),
        'due_messages': ('device', 'verify_consumption_ack'),
        'pending_commands': ('core', 'check_command_receipt'),
        'pending_creations': ('core', 'check_creation_receipt'),
        'unresolved_commands': ('core', 'reconcile_dispatch_without_retry'),
        'unresolved_creations': ('device', 'verify_reserved_identity_without_respawn'),
        'pending_codex_resume_pending': ('core', 'reconcile_resume_fence'),
        'pending_codex_archived_fork': ('core', 'reconcile_archived_fork'),
        'pending_pi_resume_attempt': ('core', 'reconcile_resume_attempt'),
        'pending_pty_resume_attempt': ('core', 'reconcile_resume_attempt'),
        'pending_dsh_fork_pending': ('core', 'reconcile_resume_fence'),
        'pending_opencode_fork_pending': ('core', 'reconcile_resume_fence'),
        'pending_opencode_rewind_pending': ('core', 'reconcile_rewind'),
        'running_but_inactive': ('core', 'verify_session_lifecycle'),
    }
    review = [{'kind': name, 'owner': actions[name][0], 'next': actions[name][1]}
              for name, count in counts.items() if count]
    print(json.dumps({'status': 'defer' if busy else 'quiet_snapshot', 'counts': counts, 'review': review}))
    return 1 if busy else 0


if __name__ == '__main__':
    sys.exit(main())
