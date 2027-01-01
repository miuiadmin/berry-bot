//! Compile-time build identity stamp for `berry` CLI (`2.2-W0-10` / P9).
//!
//! Watches only explicit `BERRY_BUILD_*` environment variables so local dev
//! builds never suffer cache invalidation on unrelated git operations.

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
    let out = env::var_os("OUT_DIR").expect("OUT_DIR is set for build scripts");
    let out_dir = Path::new(&out);
    for (env_key, file_name) in [
        ("BERRY_BUILD_LABEL", "build_label.txt"),
        ("BERRY_BUILD_NUMBER", "build_number.txt"),
        ("BERRY_BUILD_GIT_SHA", "build_git_sha.txt"),
        ("BERRY_BUILD_DATE", "build_date.txt"),
        ("BERRY_BUILD_CHANNEL", "build_channel.txt"),
        ("TARGET", "build_target.txt"),
    ] {
        let val = env::var(env_key).unwrap_or_default();
        fs::write(out_dir.join(file_name), val.trim()).expect("write build stamp file");
    }
}
