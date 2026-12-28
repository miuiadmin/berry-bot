//! Import pipeline: legacy SQLite -> MySQL (`berry-store`).
//!
//! Idempotency:
//! * Machines are get-or-create by legacy id (`register_machine`): a row that
//!   does not exist yet is created offline, with the legacy `created_at`; a
//!   row that exists (a runner may be connected for it) is only filled in
//!   where its name or runner version was blank.
//! * Sessions are get-or-create by legacy id (`create_session` returns the
//!   existing row untouched). On first insert the legacy `created_at` /
//!   `updated_at` are restored with a small SQL update because `NewSession`
//!   does not carry timestamps; an existing session is never re-dated.
//! * Messages upsert by legacy id (`insert_message`).
//! * Events carry deterministic `eventId`s (`derive_event_id`) so a second run
//!   dedupes every `(session_id, event_id)` and reports `events_deduplicated`.
//!
//! Performance note: each message is one `insert_message` transaction plus
//! one `append_events` transaction for its event batch, so the importer is
//! intentionally simple and safe at test scale. For large databases a future
//! slice should add bulk insert / bulk append APIs to `berry-store` (or wrap
//! each session in a single transaction) instead of one round-trip per row.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::Instant;

use berry_store::{AppendOutcome, MachineRegistration, NewMessage, NewSession, Store};
use serde_json::Value;
use std::collections::HashMap;

use crate::decode::decode_message;
use crate::legacy_sqlite::{HUB_OWN_ARCHIVE_REASONS, LegacyMachine, LegacyReader};
use crate::{ImportError, ImportReport};

/// Maximum character lengths of the MySQL columns the importer fills.
pub(crate) const MAX_ID: usize = 64;
pub(crate) const MAX_NAMESPACE: usize = 64;
pub(crate) const MAX_MACHINE_ID: usize = 64;
pub(crate) const MAX_MACHINE_NAME: usize = 191;
pub(crate) const MAX_MACHINE_VERSION: usize = 64;
pub(crate) const MAX_TAG: usize = 191;
pub(crate) const MAX_AGENT: usize = 64;
pub(crate) const MAX_MODEL: usize = 191;
pub(crate) const MAX_CWD: usize = 1024;
pub(crate) const MAX_TITLE: usize = 512;
pub(crate) const MAX_LOCAL_ID: usize = 128;

/// Fitted session fields shared by importers. `updated_at` is the effective
/// value written to the store (falls back to `created_at` when zero); the
/// helper restores both legacy timestamps after creating a session.
pub(crate) struct ImportedSessionFields {
    pub id: String,
    pub namespace: String,
    pub machine_id: Option<String>,
    pub tag: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub metadata: Option<Value>,
    pub title: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What an import of the old installation is told beyond its files.
///
/// `machine_aliases` are `old=new` pairs: a machine that went by another id
/// before — the same Mac, installed a second time — is taken for the newer
/// one. Its sessions then name the newer id, the machine a runner answers
/// for, and no row is registered under the old one, which would only ever
/// show as offline.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LegacyOptions {
    pub machine_aliases: Vec<String>,
    /// Bring up to date what is here already, and create nothing: a session
    /// the new hub no longer has (deleted there) is left alone, and so is a
    /// message deleted there. For an import after the old hub stopped being
    /// the record — a re-import that must not bring back what a person
    /// deleted on the new side.
    pub existing_only: bool,
    /// Bring back a session this hub has deleted. An import leaves those
    /// alone by default (the hub keeps a tombstone for each) however it is
    /// run — what a person deleted on the new side is not the old side's to
    /// bring back. This says to bring them back after all, and to forget the
    /// tombstone, so later imports go on updating them.
    pub bring_deleted: bool,
}

impl LegacyOptions {
    /// The aliases as a map, or why they cannot be read: both sides of every
    /// pair, no id taken for two machines, no id standing for itself.
    pub fn machine_alias_map(&self) -> Result<HashMap<String, String>, ImportError> {
        let mut map = HashMap::new();
        for pair in &self.machine_aliases {
            let Some((old, new)) = pair.split_once('=') else {
                return Err(ImportError::InvalidOptions(format!(
                    "machine alias `{pair}` is not `old=new`"
                )));
            };
            let (old, new) = (old.trim(), new.trim());
            if old.is_empty() || new.is_empty() {
                return Err(ImportError::InvalidOptions(format!(
                    "machine alias `{pair}` is not `old=new`"
                )));
            }
            if let Some(other) = map.get(old) {
                return Err(ImportError::InvalidOptions(format!(
                    "machine {old} is taken for both {other} and {new}"
                )));
            }
            map.insert(old.to_string(), new.to_string());
        }
        for (old, new) in &map {
            if old == new {
                return Err(ImportError::InvalidOptions(format!(
                    "machine {old} is taken for itself"
                )));
            }
        }
        Ok(map)
    }
}

/// When a person had the old hub archive a session — its
/// `metadata.lifecycleState` is `archived` and the reason is the hub's own
/// work neither — in epoch ms. A session the old hub archived by itself is
/// left as it is here. An archived session without the moment is taken to
/// have been archived at the dawn of time, which archives it here only if
/// nothing live ever happened to it on this hub.
fn legacy_archived_at(legacy: &crate::legacy_sqlite::LegacySession) -> Option<i64> {
    let metadata = legacy.metadata.as_ref()?;
    if metadata.get("lifecycleState")?.as_str()? != "archived" {
        return None;
    }
    let reason = metadata.get("archiveReason").and_then(Value::as_str);
    if reason.is_some_and(|reason| HUB_OWN_ARCHIVE_REASONS.contains(&reason)) {
        return None;
    }
    Some(
        metadata
            .get("lifecycleStateSince")
            .and_then(Value::as_i64)
            .filter(|since| *since > 0)
            .unwrap_or(0),
    )
}

/// Get-or-create an imported session, restore its imported timestamps and
/// repair/write its title. Returns `true` when this run created the session.
///
/// Existing sessions are otherwise left untouched (idempotent re-runs); a
/// missing title is filled in without changing the row's `updated_at`.
pub(crate) async fn ensure_imported_session(
    store: &Store,
    fields: &ImportedSessionFields,
) -> Result<bool, ImportError> {
    let existing = store.get_session(&fields.id).await?;
    let created_this_run = existing.is_none();
    if let Some(row) = existing {
        // Repair a missing title if a previous run was interrupted between
        // creating the session and setting its title.
        if row.title.is_none()
            && let Some(title) = &fields.title
        {
            store.set_session_title(&fields.id, title).await?;
            // set_session_title bumps updated_at; restore the row's previous
            // value so the repair does not look like activity.
            sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
                .bind(row.updated_at)
                .bind(&fields.id)
                .execute(store.pool())
                .await?;
        }
    } else {
        let new = NewSession {
            id: Some(fields.id.clone()),
            namespace: Some(fields.namespace.clone()),
            machine_id: fields.machine_id.clone(),
            tag: fields.tag.clone(),
            agent: fields.agent.clone(),
            model: fields.model.clone(),
            cwd: fields.cwd.clone(),
            metadata: fields.metadata.clone(),
        };
        store.create_session(new).await?;
        if let Some(title) = &fields.title {
            store.set_session_title(&fields.id, title).await?;
        }
        // create_session stamps wall-clock times; restore the legacy
        // timestamps so the imported session keeps its history.
        let target_updated_at = if fields.updated_at > 0 {
            fields.updated_at
        } else {
            fields.created_at
        };
        sqlx::query("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?")
            .bind(fields.created_at)
            .bind(target_updated_at)
            .bind(&fields.id)
            .execute(store.pool())
            .await?;
    }
    Ok(created_this_run)
}

/// Restore `sessions.updated_at` after event appends bumped it to ingest time.
pub(crate) async fn restore_imported_session_updated_at(
    store: &Store,
    session_id: &str,
    updated_at: i64,
) -> Result<(), ImportError> {
    sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .bind(updated_at)
        .bind(session_id)
        .execute(store.pool())
        .await?;
    Ok(())
}

/// Fold event append outcomes into the report counters.
pub(crate) fn record_event_outcomes(report: &mut ImportReport, outcomes: Vec<AppendOutcome>) {
    for outcome in outcomes {
        if outcome.deduplicated {
            report.events_deduplicated += 1;
        } else {
            report.events_created += 1;
        }
    }
}

/// Synchronous facade for the CLI. Builds a private multi-thread Tokio
/// runtime. Calling it from inside an existing Tokio runtime returns
/// `ImportError::Runtime`; use [`import_legacy_sqlite_async`] there instead.
pub fn import_legacy_sqlite(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    import_legacy_sqlite_with(sqlite_path, mysql_url, dry_run, &LegacyOptions::default())
}

/// [`import_legacy_sqlite`] with the options in [`LegacyOptions`] read.
pub fn import_legacy_sqlite_with(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
    options: &LegacyOptions,
) -> Result<ImportReport, ImportError> {
    private_runtime("import_legacy_sqlite", "import_legacy_sqlite_async")?.block_on(
        import_legacy_sqlite_with_async(sqlite_path, mysql_url, dry_run, options),
    )
}

/// Register the machines of an old installation, and nothing else.
///
/// For as long as the old hub still runs beside the new one: the sessions
/// imported earlier then name a machine the hub knows, under the name the
/// person gave it, without bringing over what was written since — that is
/// for the final import.
pub async fn register_legacy_machines_async(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    register_legacy_machines_with_async(sqlite_path, mysql_url, dry_run, &LegacyOptions::default())
        .await
}

/// [`register_legacy_machines_async`] with the options in
/// [`LegacyOptions`] read.
pub async fn register_legacy_machines_with_async(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
    options: &LegacyOptions,
) -> Result<ImportReport, ImportError> {
    let aliases = options.machine_alias_map()?;
    let start = Instant::now();
    let reader = LegacyReader::open(sqlite_path)?;
    let machines = reader.read_machines()?;
    let mut report = ImportReport {
        machines_total: machines.len() as u64,
        warnings: reader.warnings().to_vec(),
        dry_run,
        ..Default::default()
    };
    if !dry_run {
        let store = Store::connect_and_migrate(mysql_url).await?;
        register_machines(&store, &machines, &aliases, &mut report).await?;
    }
    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}

/// Synchronous facade of [`register_legacy_machines_async`] for the CLI.
pub fn register_legacy_machines(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    register_legacy_machines_with(sqlite_path, mysql_url, dry_run, &LegacyOptions::default())
}

/// [`register_legacy_machines`] with the options in [`LegacyOptions`] read.
pub fn register_legacy_machines_with(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
    options: &LegacyOptions,
) -> Result<ImportReport, ImportError> {
    private_runtime("register_legacy_machines", "register_legacy_machines_async")?.block_on(
        register_legacy_machines_with_async(sqlite_path, mysql_url, dry_run, options),
    )
}

/// A private runtime for a synchronous importer, refused inside an existing one.
pub(crate) fn private_runtime(
    caller: &str,
    async_name: &str,
) -> Result<tokio::runtime::Runtime, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(format!(
            "{caller} cannot be called inside a tokio runtime; use {async_name}"
        )));
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))
}

/// Async entry point. When `dry_run` is true the legacy database is only read
/// and counted; MySQL is not contacted and nothing is written.
pub async fn import_legacy_sqlite_async(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    import_legacy_sqlite_with_async(sqlite_path, mysql_url, dry_run, &LegacyOptions::default())
        .await
}

/// [`import_legacy_sqlite_async`] with the options in [`LegacyOptions`] read
/// (a malformed option is refused before anything is read or written).
pub async fn import_legacy_sqlite_with_async(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
    options: &LegacyOptions,
) -> Result<ImportReport, ImportError> {
    let aliases = options.machine_alias_map()?;
    let start = Instant::now();
    let reader = LegacyReader::open(sqlite_path)?;
    let sessions = reader.read_sessions()?;
    let machines = reader.read_machines()?;
    let total_messages = reader.total_messages()?;
    // The state grouping a reconciliation compares against an independent SQL
    // grouping of the same legacy file — reported by dry run and apply alike.
    let legacy_states = Some(reader.state_counts(&sessions, machines.len() as u64)?);

    if dry_run {
        let mut report = ImportReport {
            sessions_total: sessions.len() as u64,
            messages_total: total_messages,
            machines_total: machines.len() as u64,
            warnings: reader.warnings().to_vec(),
            legacy_states,
            dry_run: true,
            ..Default::default()
        };
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = Store::connect_and_migrate(mysql_url).await?;
    let epochs = reader.message_epochs()?;

    let mut report = ImportReport {
        sessions_total: sessions.len() as u64,
        messages_total: total_messages,
        machines_total: machines.len() as u64,
        warnings: reader.warnings().to_vec(),
        legacy_states,
        dry_run: false,
        ..Default::default()
    };

    // Machines go in first, so a session never points at a machine the hub
    // does not know — the newer id a machine is taken for included, when a
    // runner registered it.
    let mut known_machines = register_machines(&store, &machines, &aliases, &mut report).await?;
    for newer in aliases.values() {
        if store.get_machine(newer).await?.is_some() {
            known_machines.insert(newer.clone());
        }
    }

    let mut counted_messages: u64 = 0;
    let mut fallback_counts: BTreeMap<&'static str, u64> = BTreeMap::new();
    let mut undecodable: u64 = 0;
    let mut bad_message_ids: u64 = 0;
    let mut bad_local_ids: u64 = 0;
    let mut session_epoch_nonzero: u64 = 0;
    let mut sessions_without_machine_row: u64 = 0;
    let mut sessions_absent: u64 = 0;
    let mut sessions_tombstoned: u64 = 0;
    let mut sessions_archived: u64 = 0;
    let mut messages_tombstoned: u64 = 0;
    let mut messages_pruned_taken: u64 = 0;

    // Sessions deleted on this hub stay deleted, whatever mode the import
    // runs in.
    let deleted_sessions = if options.bring_deleted {
        HashSet::new()
    } else {
        store.list_deleted_session_ids().await?
    };

    for legacy in &sessions {
        if legacy.id.is_empty() || legacy.id.chars().count() > MAX_ID {
            report.warnings.push(format!(
                "skipped session with invalid or oversized id ({} chars); its messages are skipped",
                legacy.id.chars().count()
            ));
            continue;
        }
        let session_id = legacy.id.clone();

        let namespace = fit_required(
            legacy.namespace.clone(),
            "default",
            MAX_NAMESPACE,
            "namespace",
            &session_id,
            &mut report.warnings,
        );
        let tag = fit_optional(
            legacy.tag.clone(),
            MAX_TAG,
            "tag",
            &session_id,
            &mut report.warnings,
        );
        let machine_id = fit_optional(
            legacy
                .machine_id
                .as_deref()
                .map(|id| aliases.get(id).cloned().unwrap_or_else(|| id.to_string())),
            MAX_MACHINE_ID,
            "machine_id",
            &session_id,
            &mut report.warnings,
        );
        if machine_id
            .as_deref()
            .is_some_and(|id| !known_machines.contains(id))
        {
            sessions_without_machine_row += 1;
        }
        let agent = fit_optional(
            legacy.agent.clone(),
            MAX_AGENT,
            "agent",
            &session_id,
            &mut report.warnings,
        );
        let model = fit_optional(
            legacy.model.clone(),
            MAX_MODEL,
            "model",
            &session_id,
            &mut report.warnings,
        );
        let cwd = fit_optional(
            legacy.cwd.clone(),
            MAX_CWD,
            "cwd",
            &session_id,
            &mut report.warnings,
        );
        let title = fit_optional(
            legacy.title.clone(),
            MAX_TITLE,
            "title",
            &session_id,
            &mut report.warnings,
        );

        let created_at = legacy.created_at;
        let target_updated_at = if legacy.updated_at > 0 {
            legacy.updated_at
        } else {
            created_at
        };

        // The old hub kept its two pins in columns of its own; the new hub
        // keeps the project pin on the row and the global pin in the
        // session's metadata (`globalPinned`). Carry both over.
        let mut metadata = legacy.metadata.clone();
        if legacy.global_pinned {
            match metadata.as_mut() {
                Some(Value::Object(map)) => {
                    map.entry("globalPinned".to_string())
                        .or_insert(Value::Bool(true));
                }
                _ => {
                    let mut map = serde_json::Map::new();
                    map.insert("globalPinned".to_string(), Value::Bool(true));
                    metadata = Some(Value::Object(map));
                }
            }
        }
        let fields = ImportedSessionFields {
            id: session_id.clone(),
            namespace,
            machine_id,
            tag,
            agent,
            model,
            cwd,
            metadata,
            title,
            created_at,
            updated_at: target_updated_at,
        };
        if deleted_sessions.contains(&session_id) {
            sessions_tombstoned += 1;
            continue;
        }
        if options.existing_only && store.get_session(&session_id).await?.is_none() {
            sessions_absent += 1;
            continue;
        }
        let created_this_run = ensure_imported_session(&store, &fields).await?;
        // The old hub's project pin comes over once, when the session is
        // created here — a pin a person set on this hub is theirs to keep.
        if created_this_run && legacy.pinned {
            sqlx::query("UPDATE sessions SET pinned = 1 WHERE id = ?")
                .bind(&session_id)
                .execute(store.pool())
                .await?;
        }
        // The old hub's ordering clock comes over as it was: the latest user
        // message time it recorded, never moved back by a re-import.
        if let Some(last_user_message_at) = legacy.last_user_message_at {
            sqlx::query(
                "UPDATE sessions SET last_user_message_at = GREATEST(COALESCE(last_user_message_at, 0), ?) WHERE id = ?",
            )
            .bind(last_user_message_at)
            .bind(&session_id)
            .execute(store.pool())
            .await?;
        }
        if options.bring_deleted {
            store.forget_deleted_session(&session_id).await?;
        }
        // Archived on the old hub, archived here — unless it was used here
        // after that. An import never un-archives: a session a person opened
        // again here and used is theirs to keep.
        if let Some(archived_at) = legacy_archived_at(legacy)
            && store
                .archive_session_unless_used_since(&session_id, archived_at)
                .await?
        {
            sessions_archived += 1;
        }
        if created_this_run {
            report.sessions_created += 1;
        } else {
            report.sessions_existing += 1;
        }
        // Messages deleted on this side stay deleted.
        let tombstones: HashSet<String> = if options.existing_only {
            store
                .list_deleted_message_ids(&session_id)
                .await?
                .into_iter()
                .collect()
        } else {
            HashSet::new()
        };

        let mut seen_local_ids: HashSet<String> = HashSet::new();
        let messages = reader.messages_for_session(&session_id)?;
        // What the old hub keeps of this session.
        let mut old_ids: HashSet<String> = HashSet::with_capacity(messages.len());
        for msg in &messages {
            counted_messages += 1;
            old_ids.insert(msg.id.clone());
            if tombstones.contains(&msg.id) {
                messages_tombstoned += 1;
                continue;
            }
            if msg.id.is_empty() || msg.id.chars().count() > MAX_ID {
                report.messages_skipped += 1;
                bad_message_ids += 1;
                continue;
            }
            if msg.content_undecodable {
                undecodable += 1;
            }

            let mut local_id = msg.local_id.clone();
            if let Some(lid) = local_id.clone() {
                if lid.chars().count() > MAX_LOCAL_ID {
                    bad_local_ids += 1;
                    local_id = None;
                } else if !seen_local_ids.insert(lid) {
                    // Legacy unique index ignored NULLs; a duplicate non-null
                    // local_id would violate the MySQL unique key. Preserve
                    // the first row's local_id and NULL the duplicate.
                    bad_local_ids += 1;
                    local_id = None;
                }
            }

            let decoded = decode_message(&session_id, &msg.id, msg.created_at, &msg.content);
            if decoded.raw_fallback {
                *fallback_counts.entry(decoded.kind.label()).or_default() += 1;
            }

            // What the old hub kept of the delivery comes along: a message
            // its agent took is taken here too, not waiting for one.
            store
                .insert_message_with_delivery(
                    NewMessage {
                        id: msg.id.clone(),
                        session_id: session_id.clone(),
                        seq: msg.seq,
                        local_id,
                        role: Some(decoded.role_hint.as_str().to_string()),
                        content: decoded.content,
                        created_at: msg.created_at,
                    },
                    msg.invoked_at,
                    msg.delivery_state.as_deref(),
                )
                .await?;
            report.messages_imported += 1;

            if !decoded.events.is_empty() {
                let outcomes = store.append_events(&session_id, decoded.events).await?;
                record_event_outcomes(&mut report, outcomes);
            }
        }

        // The old hub prunes a session's projected rows while it runs, and
        // only rows the agent took. A row of this session it no longer has
        // (its ids are uuids; this hub's own prompts carry the client's id)
        // that still reads `queued` here with nothing to dispatch it was
        // taken and then pruned: say so, at when it was made (the time it
        // was taken went with the row). Nor does the old hub hold a row with
        // no local id for anyone, so a few old ones it never stamped are not
        // prompts to wait for here either. A prompt the old hub still has
        // keeps what that says of it.
        for (id, local_id, created_at) in store.list_untaken_queued_prompts(&session_id).await? {
            if !is_uuid(&id) || (local_id.is_some() && old_ids.contains(&id)) {
                continue;
            }
            store
                .mark_message_invoked(&session_id, &id, created_at)
                .await?;
            store
                .set_message_delivery_state(&session_id, &id, "invoked")
                .await?;
            messages_pruned_taken += 1;
        }

        if epochs.get(&session_id).is_some_and(|epoch| *epoch != 0) {
            session_epoch_nonzero += 1;
        }

        if created_this_run {
            // append_event bumps `sessions.updated_at` to ingest time; restore
            // the legacy updated_at so imported history keeps its chronology.
            restore_imported_session_updated_at(&store, &session_id, target_updated_at).await?;
        }
    }

    // Sessions the old hub no longer has at all get the same look: an earlier
    // import brought them, and nothing since has spoken for their prompts.
    let old_session_ids: Vec<String> = sessions
        .iter()
        .filter(|legacy| !legacy.id.is_empty() && legacy.id.chars().count() <= MAX_ID)
        .map(|legacy| legacy.id.clone())
        .collect();
    for (session_id, id, _local_id, created_at) in store
        .list_untaken_queued_prompts_outside(&old_session_ids)
        .await?
    {
        if !is_uuid(&id) {
            continue;
        }
        store
            .mark_message_invoked(&session_id, &id, created_at)
            .await?;
        store
            .set_message_delivery_state(&session_id, &id, "invoked")
            .await?;
        messages_pruned_taken += 1;
    }

    let remaining_messages = total_messages.saturating_sub(counted_messages);
    if remaining_messages > 0 {
        report.messages_skipped += remaining_messages;
        report.warnings.push(format!(
            "{remaining_messages} legacy message(s) belong to unknown or skipped sessions and were not imported"
        ));
    }
    if bad_message_ids > 0 {
        report.warnings.push(format!(
            "{bad_message_ids} legacy message(s) had an empty or >{MAX_ID}-char id and were skipped"
        ));
    }
    if bad_local_ids > 0 {
        report.warnings.push(format!(
            "{bad_local_ids} legacy message(s) had a duplicate or >{MAX_LOCAL_ID}-char local_id; local_id stored as NULL"
        ));
    }
    if undecodable > 0 {
        report.warnings.push(format!(
            "{undecodable} legacy message(s) had undecodable compressed content; stored as placeholder raw text"
        ));
    }
    for (kind, count) in fallback_counts {
        report.warnings.push(format!(
            "{count} legacy message(s) used the raw JSON fallback (kind={kind}; tool/thinking/unknown/system rows)"
        ));
    }
    if session_epoch_nonzero > 0 {
        report.warnings.push(format!(
            "{session_epoch_nonzero} session(s) had a non-zero legacy message_epochs value; history was imported at epoch 0"
        ));
    }
    if sessions_without_machine_row > 0 {
        report.warnings.push(format!(
            "{sessions_without_machine_row} session(s) name a machine with no row in the old machines table; the hub reports them as unavailable with reason `no_machine` until a runner connects under that id"
        ));
    }
    report.sessions_absent = sessions_absent;
    report.sessions_tombstoned = sessions_tombstoned;
    report.sessions_archived = sessions_archived;
    if sessions_archived > 0 {
        report.warnings.push(format!(
            "{sessions_archived} session(s) the old hub had archived were archived here too"
        ));
    }
    report.messages_tombstoned = messages_tombstoned;
    report.messages_pruned_taken = messages_pruned_taken;
    if sessions_absent > 0 || messages_tombstoned > 0 {
        report.warnings.push(format!(
            "existing only: {sessions_absent} session(s) not on this hub and {messages_tombstoned} message(s) deleted here were left alone"
        ));
    }
    if sessions_tombstoned > 0 {
        report.warnings.push(format!(
            "{sessions_tombstoned} session(s) deleted here stay deleted (--bring-deleted brings them back)"
        ));
    }
    if messages_pruned_taken > 0 {
        report.warnings.push(format!(
            "{messages_pruned_taken} prompt(s) the old hub pruned after the agent took them were noted as taken"
        ));
    }

    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}

/// Register every legacy machine as an offline machine and return the ids
/// that now have a row.
///
/// A machine the hub already knows (a runner may be connected for it) keeps
/// its online state and only gains a name or runner version where it had
/// none, so a re-run never makes a connected machine look offline. A machine
/// taken for a newer one ([`LegacyOptions::machine_aliases`]) gets no row.
async fn register_machines(
    store: &Store,
    machines: &[LegacyMachine],
    aliases: &HashMap<String, String>,
    report: &mut ImportReport,
) -> Result<HashSet<String>, ImportError> {
    let mut known = HashSet::with_capacity(machines.len());
    for machine in machines {
        if let Some(newer) = aliases.get(machine.id.trim()) {
            report.warnings.push(format!(
                "machine {} is taken for {newer} (--machine-alias): its row is not registered",
                machine.id.trim()
            ));
            continue;
        }
        if machine.id.trim().is_empty() || machine.id.chars().count() > MAX_MACHINE_ID {
            report.warnings.push(format!(
                "skipped machine row with an empty or >{MAX_MACHINE_ID}-char id ({} chars)",
                machine.id.chars().count()
            ));
            continue;
        }
        let machine_id = machine.id.clone();
        store
            .register_machine(MachineRegistration {
                id: machine_id.clone(),
                namespace: machine.namespace.as_deref().map(|value| {
                    fit_machine_field(
                        value,
                        MAX_NAMESPACE,
                        "namespace",
                        &machine_id,
                        &mut report.warnings,
                    )
                }),
                name: machine.name.as_deref().map(|value| {
                    fit_machine_field(
                        value,
                        MAX_MACHINE_NAME,
                        "name",
                        &machine_id,
                        &mut report.warnings,
                    )
                }),
                runner_version: machine.runner_version.as_deref().map(|value| {
                    fit_machine_field(
                        value,
                        MAX_MACHINE_VERSION,
                        "runner_version",
                        &machine_id,
                        &mut report.warnings,
                    )
                }),
                created_at: (machine.created_at > 0).then_some(machine.created_at),
            })
            .await?;
        known.insert(machine_id);
        report.machines_registered += 1;
    }
    Ok(known)
}

/// Whether `id` is shaped like the old hub's message ids (`randomUUID()`).
fn is_uuid(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23].iter().all(|&at| bytes[at] == b'-')
        && bytes.iter().all(|b| b.is_ascii_hexdigit() || *b == b'-')
}

/// [`fit_optional`] for a machine row, named after the machine.
fn fit_machine_field(
    value: &str,
    max: usize,
    field: &str,
    machine_id: &str,
    warnings: &mut Vec<String>,
) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    warnings.push(format!(
        "machine {machine_id}: `{field}` exceeded {max} chars and was truncated"
    ));
    truncate_chars(value, max)
}

pub(crate) fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        value.to_string()
    } else {
        value.chars().take(max).collect()
    }
}

pub(crate) fn fit_required(
    value: Option<String>,
    default: &str,
    max: usize,
    field: &str,
    session_id: &str,
    warnings: &mut Vec<String>,
) -> String {
    let chosen = match value {
        Some(v) if !v.trim().is_empty() => v,
        _ => default.to_string(),
    };
    if chosen.chars().count() <= max {
        chosen
    } else {
        warnings.push(format!(
            "session {session_id}: `{field}` exceeded {max} chars and was truncated"
        ));
        truncate_chars(&chosen, max)
    }
}

pub(crate) fn fit_optional(
    value: Option<String>,
    max: usize,
    field: &str,
    session_id: &str,
    warnings: &mut Vec<String>,
) -> Option<String> {
    let value = value?;
    if value.chars().count() <= max {
        Some(value)
    } else {
        warnings.push(format!(
            "session {session_id}: `{field}` exceeded {max} chars and was truncated"
        ));
        Some(truncate_chars(&value, max))
    }
}
