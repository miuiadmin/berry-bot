//! The name of this build, for the runner to say of itself in its hello.
//!
//! The release build names each build after the commit it was built from and
//! tells it here with `BERRY_BUILD_LABEL`. It is written to a file the crate
//! includes, not read by the compiler with `option_env!`: a file's content is
//! what cargo and the compiler cache (sccache) see change, an environment
//! variable the compiler reads is not — a cached object compiled without the
//! name was reused as it was.

use std::env;
use std::fs;
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_LABEL");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_NUMBER");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_GIT_SHA");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_DATE");
    println!("cargo:rerun-if-env-changed=BERRY_BUILD_CHANNEL");
    println!("cargo:rerun-if-env-changed=BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_PEM");
    println!("cargo:rerun-if-env-changed=BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_FILES");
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

    // `2.2-W2-02` dual-key rotation: a release build may embed the transition
    // Ed25519 public key(s) beside the compiled-in legacy `ota-public.pem`, so
    // packages signed by the new offline key verify during the overlap window
    // before the old key is retired. Multiple PEM blocks may come from inline
    // `BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_PEM` or comma-separated files in
    // `BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_FILES`. Written to a file (not
    // read by the compiler with `option_env!`) so cached objects see changes.
    let mut transition = env::var("BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_PEM").unwrap_or_default();
    if let Ok(files) = env::var("BERRY_OTA_EMBED_TRANSITION_PUBLIC_KEY_FILES") {
        for path in files.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            println!("cargo:rerun-if-changed={path}");
            match fs::read_to_string(path) {
                Ok(text) => {
                    if !transition.is_empty() && !transition.ends_with('\n') {
                        transition.push('\n');
                    }
                    transition.push_str(&text);
                }
                Err(err) => {
                    println!("cargo:warning=could not read OTA transition key {path}: {err}")
                }
            }
        }
    }
    fs::write(
        out_dir.join("ota_transition_pubkeys.pem"),
        transition.trim(),
    )
    .expect("write embedded OTA transition public keys");
}
