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
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_NUMBER");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_GIT_SHA");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_DATE");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_CHANNEL");
    println!("cargo:rerun-if-env-changed=TARGET");
    let label = env::var("BERRY_BUILD_LABEL")
        .unwrap_or_default()
        .trim()
        .to_string();
    let number = env::var("BERRY_BUILD_NUMBER").unwrap_or_default();
    let git_sha = env::var("BERRY_BUILD_GIT_SHA").unwrap_or_default();
    let built_at = env::var("BERRY_BUILD_DATE").unwrap_or_default();
    let channel = env::var("BERRY_BUILD_CHANNEL").unwrap_or_default();
    let target = env::var("TARGET").unwrap_or_default();
    let out = env::var_os("OUT_DIR").expect("OUT_DIR is set for build scripts");
    let out_dir = Path::new(&out);
    fs::write(out_dir.join("build_label.txt"), label).expect("write the build label");
    fs::write(out_dir.join("build_number.txt"), number.trim()).expect("write build number");
    fs::write(out_dir.join("build_git_sha.txt"), git_sha.trim()).expect("write build git sha");
    fs::write(out_dir.join("build_date.txt"), built_at.trim()).expect("write build date");
    fs::write(out_dir.join("build_channel.txt"), channel.trim()).expect("write build channel");
    fs::write(out_dir.join("build_target.txt"), target.trim()).expect("write build target");
}
