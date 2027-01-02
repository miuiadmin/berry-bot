//! Build stamp for the unified `berry-bot` executable (same file-based pattern
//! as the other leaf artifact crates so Cargo/sccache see content changes).

use std::env;
use std::fs;
use std::path::Path;

fn main() {
    for key in [
        "BERRY_BUILD_LABEL",
        "BERRY_BUILD_NUMBER",
        "BERRY_BUILD_GIT_SHA",
        "BERRY_BUILD_DATE",
        "BERRY_BUILD_CHANNEL",
        "TARGET",
    ] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let read = |key: &str| env::var(key).unwrap_or_default().trim().to_string();
    let out = env::var_os("OUT_DIR").expect("OUT_DIR is set for build scripts");
    let out_dir = Path::new(&out);
    fs::write(out_dir.join("build_label.txt"), read("BERRY_BUILD_LABEL")).expect("write label");
    fs::write(out_dir.join("build_number.txt"), read("BERRY_BUILD_NUMBER")).expect("write number");
    fs::write(
        out_dir.join("build_git_sha.txt"),
        read("BERRY_BUILD_GIT_SHA"),
    )
    .expect("write sha");
    fs::write(out_dir.join("build_date.txt"), read("BERRY_BUILD_DATE")).expect("write date");
    fs::write(
        out_dir.join("build_channel.txt"),
        read("BERRY_BUILD_CHANNEL"),
    )
    .expect("write channel");
    fs::write(out_dir.join("build_target.txt"), read("TARGET")).expect("write target");
}
