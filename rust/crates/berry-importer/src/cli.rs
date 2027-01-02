//! `berry-importer legacy --sqlite <path> --mysql <url> [--dry-run]`
//! `berry-importer catalog --settings <settings.json> --mysql <url> [--dry-run] [--replace]`
//! `berry-importer legacy-machines --sqlite <path> --mysql <url> [--dry-run]`
//! `berry-importer claude --root <dir> --mysql <url> [--dry-run]`
//! `berry-importer codex --root <dir> --mysql <url> [--dry-run]`
//! `berry-importer opencode [--root <dir>] --mysql <url> [--dry-run]`
//! `berry-importer pi [--root <dir>] --mysql <url> [--dry-run]`
//! `berry-importer cursor [--store <dir>] --mysql <url> [--dry-run]`
//!
//! Prints the JSON `ImportReport` on stdout and each warning on stderr.
//! Exit code 0 on success, 1 on failure.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Parser, Subcommand};

use crate::cursor_transcript::default_cursor_root;
use crate::opencode_transcript::default_opencode_root;
use crate::pi_transcript::default_pi_root;
use crate::{
    CatalogImportReport, ImportError, ImportReport, LegacyOptions, import_catalog,
    import_claude_transcripts, import_codex_transcripts, import_cursor_sessions,
    import_legacy_bots, import_legacy_sqlite_with, import_legacy_tasks,
    import_opencode_transcripts, import_pi_transcripts, register_legacy_machines_with,
};

#[derive(Debug, Parser)]
#[command(
    name = "berry-importer",
    version,
    about = "Import legacy Berry/Hapi SQLite and local agent transcripts into the Berry MySQL store"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Import a legacy Berry/Hapi SQLite database (K-01/K-02).
    Legacy {
        /// Path to the legacy SQLite database file.
        #[arg(long, env = "BERRY_IMPORTER_SQLITE")]
        sqlite: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// A machine of the old hub that goes by another id now, as
        /// `old=new`: its sessions name the newer id and no row is
        /// registered under the old one. Repeatable, or comma-separated
        /// in the environment.
        #[arg(
            long = "machine-alias",
            env = "BERRY_IMPORTER_MACHINE_ALIASES",
            value_delimiter = ','
        )]
        machine_alias: Vec<String>,
        /// Bring up to date what is here already and create nothing: a
        /// session or message deleted on this hub is not brought back. For
        /// an import after the old hub stopped being the record.
        #[arg(long, env = "BERRY_IMPORTER_EXISTING_ONLY")]
        existing_only: bool,
        /// Bring back the sessions that were deleted on this hub, which an
        /// import otherwise leaves deleted in every mode.
        #[arg(long)]
        bring_deleted: bool,
        /// Read/count the legacy database only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Register the machines of a legacy Berry/Hapi SQLite database as
    /// offline machines; sessions and messages are left alone (for while the
    /// old hub still runs beside the new one).
    LegacyMachines {
        /// Path to the legacy SQLite database file.
        #[arg(long, env = "BERRY_IMPORTER_SQLITE")]
        sqlite: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// A machine of the old hub that goes by another id now, as
        /// `old=new`: its sessions name the newer id and no row is
        /// registered under the old one. Repeatable, or comma-separated
        /// in the environment.
        #[arg(
            long = "machine-alias",
            env = "BERRY_IMPORTER_MACHINE_ALIASES",
            value_delimiter = ','
        )]
        machine_alias: Vec<String>,
        /// Read/count the legacy database only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Bring the old hub's session tasks (loop and queue tasks) and their
    /// runs over (C-06). Active tasks come over paused while the old hub may
    /// still be running them; `--resume-active` keeps them active instead.
    LegacyTasks {
        /// Path to the legacy SQLite database file.
        #[arg(long, env = "BERRY_IMPORTER_SQLITE")]
        sqlite: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Read/count the legacy database only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
        /// Keep active tasks active, due at once — only for once the old
        /// runner is stopped.
        #[arg(long)]
        resume_active: bool,
    },
    /// Import the old hub's bots (G-05, H-15): the bots, the ledger of their
    /// work with its log, and the receipts still waited on. A bot keeps its
    /// name; one whose home chat was not imported is marked failed.
    LegacyBots {
        /// Path to the legacy SQLite database file.
        #[arg(long, env = "BERRY_IMPORTER_SQLITE")]
        sqlite: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Read/count the legacy database only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Import the old hub's model catalog: gateways, models and what each
    /// machine uses (the `modelCatalog` of its settings.json) (E-08). The old
    /// settings hold no keys; the hub collects them from the machines.
    Catalog {
        /// Path to the old hub's settings.json.
        #[arg(long, env = "BERRY_IMPORTER_SETTINGS")]
        settings: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Read the old settings only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
        /// Write the old records over what the Rust hub already has (rows it
        /// has are otherwise left as they are). A gateway's sealed key is
        /// never touched.
        #[arg(long)]
        replace: bool,
    },
    /// Import Claude Code local transcripts (~/.claude/projects/**/*.jsonl) (K-03).
    Claude {
        /// Root directory scanned recursively for `*.jsonl` transcripts
        /// (e.g. ~/.claude/projects).
        #[arg(long, env = "BERRY_IMPORTER_CLAUDE_ROOT")]
        root: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Scan/count the transcripts only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Import Codex local rollouts (~/.codex/sessions/**/*.jsonl) (K-05).
    Codex {
        /// Root directory scanned recursively for `*.jsonl` rollouts
        /// (e.g. ~/.codex/sessions).
        #[arg(long, env = "BERRY_IMPORTER_CODEX_ROOT")]
        root: PathBuf,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Scan/count the transcripts only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Import OpenCode local sessions (default ~/.local/share/opencode) (K-05).
    Opencode {
        /// OpenCode data root holding `opencode.db` and/or `storage/`.
        /// Defaults to `$OPENCODE_HOME`, else `$XDG_DATA_HOME/opencode`, else
        /// `~/.local/share/opencode`.
        #[arg(long, env = "BERRY_IMPORTER_OPENCODE_ROOT")]
        root: Option<PathBuf>,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Scan/count the sessions only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Import Pi local sessions (default ~/.pi/agent/sessions) (K-05).
    Pi {
        /// Pi sessions root scanned recursively for `*.jsonl` transcripts.
        /// Defaults to `$PI_CODING_AGENT_SESSION_DIR`, else
        /// `$PI_CODING_AGENT_DIR/sessions`, else `~/.pi/agent/sessions`.
        #[arg(long, env = "BERRY_IMPORTER_PI_ROOT")]
        root: Option<PathBuf>,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Scan/count the sessions only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
    /// Import Cursor local sessions (legacy chats/acp-sessions + state.vscdb) (K-04).
    Cursor {
        /// Cursor data root: `~/.cursor`, a Cursor `User` directory
        /// (`~/Library/Application Support/Cursor/User` on macOS,
        /// `~/.config/Cursor/User` on Linux), its parent, or a single
        /// `store.db` / `state.vscdb` file.
        #[arg(long, env = "BERRY_IMPORTER_CURSOR_ROOT")]
        store: Option<PathBuf>,
        /// MySQL connection URL, e.g. mysql://user:pass@host:3306/db.
        #[arg(long, env = "BERRY_IMPORTER_MYSQL")]
        mysql: String,
        /// Scan/count the sessions only; do not touch MySQL.
        #[arg(long)]
        dry_run: bool,
    },
}

/// Run the importer CLI with an explicit argv (argv[0] + arguments).
pub fn run_args(args: Vec<String>) -> ExitCode {
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(err) => {
            let _ = err.print();
            return ExitCode::from(if err.use_stderr() { 2 } else { 0 });
        }
    };
    match cli.command {
        Command::Legacy {
            sqlite,
            mysql,
            machine_alias,
            dry_run,
            existing_only,
            bring_deleted,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            let options = LegacyOptions {
                machine_aliases: machine_alias,
                existing_only: existing_only || env_truthy("BERRY_IMPORTER_EXISTING_ONLY"),
                bring_deleted,
            };
            match run(&sqlite, &mysql, dry_run, &options) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::LegacyMachines {
            sqlite,
            mysql,
            machine_alias,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            let options = LegacyOptions {
                machine_aliases: machine_alias,
                ..Default::default()
            };
            match run_legacy_machines(&sqlite, &mysql, dry_run, &options) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::LegacyTasks {
            sqlite,
            mysql,
            dry_run,
            resume_active,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            match run_legacy_tasks(&sqlite, &mysql, dry_run, resume_active) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::LegacyBots {
            sqlite,
            mysql,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            match run_legacy_bots(&sqlite, &mysql, dry_run) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::Catalog {
            settings,
            mysql,
            dry_run,
            replace,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            match run_catalog(&settings, &mysql, dry_run, replace) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::Claude {
            root,
            mysql,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            match run_claude(&root, &mysql, dry_run) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::Codex {
            root,
            mysql,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            match run_codex(&root, &mysql, dry_run) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::Opencode {
            root,
            mysql,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            let root = root.unwrap_or_else(default_opencode_root);
            match run_opencode(&root, &mysql, dry_run) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::Pi {
            root,
            mysql,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            let root = root.unwrap_or_else(default_pi_root);
            match run_pi(&root, &mysql, dry_run) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Command::Cursor {
            store,
            mysql,
            dry_run,
        } => {
            let dry_run = dry_run || env_truthy("BERRY_IMPORTER_DRY_RUN");
            let store = store.unwrap_or_else(default_cursor_root);
            match run_cursor(&store, &mysql, dry_run) {
                Ok(_) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
    }
}

fn run(
    sqlite: &Path,
    mysql: &str,
    dry_run: bool,
    options: &LegacyOptions,
) -> Result<ImportReport, ImportError> {
    let report = import_legacy_sqlite_with(sqlite, mysql, dry_run, options)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_legacy_machines(
    sqlite: &Path,
    mysql: &str,
    dry_run: bool,
    options: &LegacyOptions,
) -> Result<ImportReport, ImportError> {
    let report = register_legacy_machines_with(sqlite, mysql, dry_run, options)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_legacy_tasks(
    sqlite: &Path,
    mysql: &str,
    dry_run: bool,
    resume_active: bool,
) -> Result<ImportReport, ImportError> {
    let report = import_legacy_tasks(sqlite, mysql, dry_run, resume_active)?;
    emit_report(&report)?;
    Ok(report)
}

/// Legacy `berry-importer` binary entrypoint.
pub fn main_entry() -> ExitCode {
    run_args(std::env::args().collect())
}

fn run_legacy_bots(sqlite: &Path, mysql: &str, dry_run: bool) -> Result<ImportReport, ImportError> {
    let report = import_legacy_bots(sqlite, mysql, dry_run)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_claude(root: &Path, mysql: &str, dry_run: bool) -> Result<ImportReport, ImportError> {
    let report = import_claude_transcripts(root, mysql, dry_run)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_catalog(
    settings: &Path,
    mysql: &str,
    dry_run: bool,
    replace: bool,
) -> Result<CatalogImportReport, ImportError> {
    let report = import_catalog(settings, mysql, dry_run, replace)?;
    for warning in &report.warnings {
        eprintln!("warning: {warning}");
    }
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(report)
}

fn run_codex(root: &Path, mysql: &str, dry_run: bool) -> Result<ImportReport, ImportError> {
    let report = import_codex_transcripts(root, mysql, dry_run)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_opencode(root: &Path, mysql: &str, dry_run: bool) -> Result<ImportReport, ImportError> {
    let report = import_opencode_transcripts(root, mysql, dry_run)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_pi(root: &Path, mysql: &str, dry_run: bool) -> Result<ImportReport, ImportError> {
    let report = import_pi_transcripts(root, mysql, dry_run)?;
    emit_report(&report)?;
    Ok(report)
}

fn run_cursor(store: &Path, mysql: &str, dry_run: bool) -> Result<ImportReport, ImportError> {
    let report = import_cursor_sessions(store, mysql, dry_run)?;
    emit_report(&report)?;
    Ok(report)
}

fn emit_report(report: &ImportReport) -> Result<(), ImportError> {
    for warning in &report.warnings {
        eprintln!("warning: {warning}");
    }
    println!("{}", serde_json::to_string_pretty(report)?);
    Ok(())
}

fn env_truthy(name: &str) -> bool {
    std::env::var(name)
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}
