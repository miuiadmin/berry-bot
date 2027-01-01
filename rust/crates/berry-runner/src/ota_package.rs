//! Signed `tar.zst` dual-binary runtime package extraction (`P12` / `2.2-W2-02`).
//!
//! The signed manifest (`X-Berry-Ota-Manifest`) binds the archive's hash and
//! the hash/size of every file inside it. Extraction is strict: only regular
//! files named `berry-runner` and `berry` are accepted, written into a fresh
//! directory, verified against the signed manifest and made executable before
//! `ab::SlotStore::install_candidate_bundle` atomically moves them into the
//! inactive slot.

use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::ota_verify::VerifiedOtaManifest;

pub const RUNNER_ENTRY: &str = "berry-runner";
pub const CLI_ENTRY: &str = "berry";
const MAX_UNPACK_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct UnpackedPackage {
    pub runner: PathBuf,
    pub cli: PathBuf,
    pub root: PathBuf,
}

fn entry_name(path: &Path) -> Option<String> {
    let mut parts = path.components();
    let first = match parts.next()? {
        Component::CurDir => parts.next()?,
        other => other,
    };
    if parts.next().is_some() {
        return None;
    }
    match first {
        Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
        _ => None,
    }
}

/// Extract and verify a signed `tar.zst` dual-binary package into `dest`.
pub fn unpack_tar_zstd(
    archive: &Path,
    dest: &Path,
    manifest: &VerifiedOtaManifest,
) -> Result<UnpackedPackage, String> {
    let result = unpack_inner(archive, dest, manifest);
    if result.is_err() {
        let _ = std::fs::remove_dir_all(dest);
    }
    result
}

fn unpack_inner(
    archive: &Path,
    dest: &Path,
    manifest: &VerifiedOtaManifest,
) -> Result<UnpackedPackage, String> {
    if !manifest.is_tar_zstd() {
        return Err("OTA manifest is not a tar.zst package".to_string());
    }
    let runner_spec = manifest
        .file(RUNNER_ENTRY)
        .ok_or_else(|| "manifest missing berry-runner identity".to_string())?;
    let cli_spec = manifest
        .file(CLI_ENTRY)
        .ok_or_else(|| "manifest missing berry identity".to_string())?;
    if dest.exists() {
        let _ = std::fs::remove_dir_all(dest);
    }
    std::fs::create_dir_all(dest).map_err(|err| format!("create {}: {err}", dest.display()))?;
    let file = std::fs::File::open(archive)
        .map_err(|err| format!("open package {}: {err}", archive.display()))?;
    let decoder =
        zstd::stream::read::Decoder::new(file).map_err(|err| format!("open zstd stream: {err}"))?;
    let mut tar = tar::Archive::new(decoder);
    let entries = tar
        .entries()
        .map_err(|err| format!("read tar entries: {err}"))?;
    let mut seen = BTreeSet::new();
    for entry in entries {
        let mut entry = entry.map_err(|err| format!("read tar entry: {err}"))?;
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            continue;
        }
        if !kind.is_file() {
            return Err("package contains a non-regular file entry".to_string());
        }
        let raw_path = entry
            .path()
            .map_err(|err| format!("read tar entry path: {err}"))?;
        let Some(name) = entry_name(&raw_path) else {
            return Err(format!(
                "package contains an unsafe path `{}`",
                raw_path.display()
            ));
        };
        let (spec, out_name) = match name.as_str() {
            RUNNER_ENTRY => (runner_spec, RUNNER_ENTRY),
            CLI_ENTRY => (cli_spec, CLI_ENTRY),
            other => return Err(format!("package contains unexpected entry `{other}`")),
        };
        if !seen.insert(name.clone()) {
            return Err(format!("package contains duplicate entry `{name}`"));
        }
        let out_path = dest.join(out_name);
        let mut out = std::fs::File::create(&out_path)
            .map_err(|err| format!("create {}: {err}", out_path.display()))?;
        let mut hasher = Sha256::new();
        let mut written = 0u64;
        let mut buffer = [0u8; 128 * 1024];
        loop {
            let read = entry
                .read(&mut buffer)
                .map_err(|err| format!("read {name} from package: {err}"))?;
            if read == 0 {
                break;
            }
            written = written.saturating_add(read as u64);
            if written > spec.size || written > MAX_UNPACK_BYTES {
                return Err(format!("{name} in package exceeds its signed size"));
            }
            hasher.update(&buffer[..read]);
            out.write_all(&buffer[..read])
                .map_err(|err| format!("write {name}: {err}"))?;
        }
        out.flush().map_err(|err| format!("flush {name}: {err}"))?;
        drop(out);
        let digest = hex::encode(hasher.finalize());
        if written != spec.size || !digest.eq_ignore_ascii_case(&spec.sha256) {
            return Err(format!(
                "{name} does not match its signed sha256/size (got {digest}/{written})"
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(0o755))
                .map_err(|err| format!("chmod {name}: {err}"))?;
        }
    }
    for required in [RUNNER_ENTRY, CLI_ENTRY] {
        if !seen.contains(required) {
            return Err(format!("package missing required entry `{required}`"));
        }
    }
    crate::ota_verify::verify_darwin_codesign(&dest.join(RUNNER_ENTRY))?;
    crate::ota_verify::verify_darwin_codesign(&dest.join(CLI_ENTRY))?;
    Ok(UnpackedPackage {
        runner: dest.join(RUNNER_ENTRY),
        cli: dest.join(CLI_ENTRY),
        root: dest.to_path_buf(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ota_verify::{OtaFileSpec, PACKAGE_TAR_ZSTD};
    use serde_json::json;

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn manifest_for(runner: &[u8], cli: &[u8]) -> VerifiedOtaManifest {
        let mut files = std::collections::BTreeMap::new();
        files.insert(
            RUNNER_ENTRY.to_string(),
            OtaFileSpec {
                sha256: sha(runner),
                size: runner.len() as u64,
            },
        );
        files.insert(
            CLI_ENTRY.to_string(),
            OtaFileSpec {
                sha256: sha(cli),
                size: cli.len() as u64,
            },
        );
        VerifiedOtaManifest {
            version: "test".to_string(),
            sha256: "a".repeat(64),
            size: 1,
            package: Some(PACKAGE_TAR_ZSTD.to_string()),
            files,
            payload: json!({}),
        }
    }

    fn make_archive(dir: &Path, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.join("pkg.tar.zst");
        let file = std::fs::File::create(&path).unwrap();
        let encoder = zstd::stream::write::Encoder::new(file, 3).unwrap();
        let mut tar = tar::Builder::new(encoder.auto_finish());
        for (name, bytes) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, name, *bytes).unwrap();
        }
        tar.finish().unwrap();
        path
    }

    fn make_unsafe_archive(dir: &Path) -> PathBuf {
        let path = dir.join("unsafe.tar.zst");
        let file = std::fs::File::create(&path).unwrap();
        let encoder = zstd::stream::write::Encoder::new(file, 3).unwrap();
        let mut tar = tar::Builder::new(encoder.auto_finish());
        let mut header = tar::Header::new_gnu();
        header.set_size(1);
        header.set_mode(0o644);
        let evil = b"../evil";
        header.as_mut_bytes()[..evil.len()].copy_from_slice(evil);
        header.set_cksum();
        tar.append(&header, &b"x"[..]).unwrap();
        tar.finish().unwrap();
        path
    }

    #[test]
    fn unpacks_signed_dual_binary_package_and_rejects_tampering() {
        let dir = std::env::temp_dir().join(format!("berry-ota-pkg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let runner = b"runner-bin";
        let cli = b"cli-bin";
        let archive = make_archive(&dir, &[(RUNNER_ENTRY, runner), (CLI_ENTRY, cli)]);
        let manifest = manifest_for(runner, cli);
        let unpacked = unpack_tar_zstd(&archive, &dir.join("out"), &manifest).expect("unpack");
        assert_eq!(std::fs::read(&unpacked.runner).unwrap(), runner);
        assert_eq!(std::fs::read(&unpacked.cli).unwrap(), cli);

        let bad_archive = make_archive(&dir, &[(RUNNER_ENTRY, runner), (CLI_ENTRY, b"evil")]);
        let bad_dir = dir.join("bad");
        assert!(unpack_tar_zstd(&bad_archive, &bad_dir, &manifest).is_err());
        assert!(!bad_dir.exists());

        let missing = make_archive(&dir, &[(RUNNER_ENTRY, runner)]);
        assert!(unpack_tar_zstd(&missing, &dir.join("missing"), &manifest).is_err());

        let unsafe_archive = make_unsafe_archive(&dir);
        assert!(unpack_tar_zstd(&unsafe_archive, &dir.join("unsafe"), &manifest).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
