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
        # `lost` is the Core's own verdict: the process that held the prompt is gone, it may have run, and it will
        # not be resent — no device can acknowledge it. Counted as due, it kept every hub that had one busy
        # forever (2026-12-25: a night of restarts left a few, and --require-idle could not pass again).
        # Pre-fence schemas have no delivery_state column and stay inspectable as they are.
        message_columns = {row[1] for row in db.execute('PRAGMA table_info(messages)')}
        if 'delivery_state' in message_columns:
            queries['due_messages'] += " AND delivery_state!='lost'"
        # Durable resume/fork fences on inactive rows are exactly the state
        # that looks quiet to turn/permission counts. Skip them on old schemas
        # (no metadata/active columns) so pre-fence DBs stay inspectable.
        session_columns = {row[1] for row in db.execute('PRAGMA table_info(sessions)')}
        has_metadata = 'metadata' in session_columns
        has_active = 'active' in session_columns
        inactive_only = ' AND COALESCE(active,0)=0' if has_active else ''
        if has_metadata:
            for key, field in [
                ('codex_resume_pending', 'codexResumePending'),
                ('codex_archived_fork', 'codexArchivedFork'),
                ('pi_resume_attempt', 'piResumeAttempt'),
                ('pty_resume_attempt', 'ptyResumeAttempt'),
                ('dsh_fork_pending', 'dshForkPending'),
                ('opencode_fork_pending', 'opencodeForkPending'),
            ]:
                queries['pending_' + key] = (
                    f"SELECT COUNT(*) FROM sessions WHERE metadata IS NOT NULL{inactive_only} "
                    f"AND json_extract(metadata, '$.{field}') IS NOT NULL"
                )
            # committed/rejected are durable tombstones kept after a rewind has
            # been settled; only the three unresolved phases block cutover.
            queries['pending_opencode_rewind_pending'] = (
                f"SELECT COUNT(*) FROM sessions WHERE metadata IS NOT NULL{inactive_only} "
                "AND json_extract(metadata, '$.opencodeRewind.phase') IN ('reserved','prepared','unknown')"
            )
        if has_metadata and has_active:
            # A normally ended, unarchived session is active=0 with
            # lifecycleState='running' and must never block cutover. Only
            # contradictory lifecycle markers are genuine leftovers: a live
            # but inactive row still marked idle/resuming (or carrying a
            # leaked durable resumingSince), and an archived row still active.
            queries['running_but_inactive'] = (
                "SELECT COUNT(*) FROM sessions WHERE metadata IS NOT NULL AND COALESCE(active,0)=0 AND ("
                "json_extract(metadata, '$.lifecycleState') IN ('idle','resuming') "
                "OR json_extract(metadata, '$.resumingSince') IS NOT NULL)"
            )
            queries['archived_but_active'] = (
                "SELECT COUNT(*) FROM sessions WHERE metadata IS NOT NULL AND active=1 "
                "AND json_extract(metadata, '$.lifecycleState')='archived'"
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
        'archived_but_active': ('core', 'verify_session_lifecycle'),
    }
    review = [{'kind': name, 'owner': actions[name][0], 'next': actions[name][1]}
              for name, count in counts.items() if count]
    print(json.dumps({'status': 'defer' if busy else 'quiet_snapshot', 'counts': counts, 'review': review}))
    return 1 if busy else 0


if __name__ == '__main__':
    sys.exit(main())
