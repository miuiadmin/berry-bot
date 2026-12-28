//! The name of this build, for the hub to say of itself in `/health`.
//!
//! The release build names each build after the commit it was built from and
//! tells it here with `BERRY_BUILD_LABEL`. It is written to a file the crate
//! includes, not read by the compiler with `option_env!`: a file's content is
//! what cargo and the compiler cache (sccache) see change, an environment
//! variable the compiler reads is not — a cached object compiled without the
//! name was reused as it was (the same `build.rs` as `berry-runner`'s).

use std::env;
use std::fs;
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_LABEL");
    let label = env::var("BERRY_BUILD_LABEL")
        .unwrap_or_default()
        .trim()
        .to_string();
    let out = env::var_os("OUT_DIR").expect("OUT_DIR is set for build scripts");
    fs::write(Path::new(&out).join("build_label.txt"), label).expect("write the build label");
}
