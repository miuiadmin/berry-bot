//! Legacy `berry-importer` binary entrypoint (canonical entry is `berry-bot import`).

use std::process::ExitCode;

fn main() -> ExitCode {
    berry_importer::cli::main_entry()
}
