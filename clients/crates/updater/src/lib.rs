#![forbid(unsafe_code)]
#![cfg(not(target_arch = "wasm32"))]

//! Native self-updater for `nako-desktop-rune`.
//!
//! Check the channel manifest (`latest.json`) and verify downloads with the configured
//! minisign public key (built-in by default). On confirmation, hand the APK to Android or
//! replace the desktop binary or macOS bundle and schedule a relaunch on exit.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use flate2::read::DeflateDecoder;
use minisign_verify::{PublicKey, Signature};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

/// Env var Rune reads at event-loop startup (`relaunch::wait_for_previous`) so a
/// relaunched process waits for this PID to finish exiting before opening its window.
const RELAUNCH_AFTER_ENV: &str = "RUNE_RELAUNCH_AFTER";
const INSTANCE_HANDED_ENV: &str = "RUNE_INSTANCE_HANDED";

/// Resolved target stored after swapping an update so Rune's `fast_exit` hook can
/// spawn the replacement after windows and tray icons have been torn down.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelaunchTarget {
    pub exe: PathBuf,
    pub bundle: Option<PathBuf>,
}

static PENDING_RELAUNCH: Mutex<Option<RelaunchTarget>> = Mutex::new(None);

/// Baked-in minisign public key (`clients/pubkey.txt`, key ID `557C0343ABD6C900`).
const DEFAULT_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDU1N0MwMzQzQUJENkM5MDAKUldRQXlkYXJRd044VmRKRFFxQk5teUpjL1VjMXlzTE9XM095c1ZQa1Q3bjNUR3loVUVjL21MT0oK";

const CANARY_MANIFEST_URL: &str =
    "https://github.com/QuillDev/nako/releases/download/desktop-rune-canary/latest.json";
const STABLE_MANIFEST_URL: &str =
    "https://github.com/QuillDev/nako/releases/download/desktop-rune-latest/latest.json";

/// Hard upper bound for a downloaded archive or extracted binary (256 MiB).
const MAX_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;

/// Running app version stamped at build time (`NAKO_DESKTOP_VERSION`), falling
/// back to `Cargo.toml`'s package version for local dev builds.
pub fn current_version() -> &'static str {
    nako_client_model::app_version()
}

/// Platform key in `latest.json` for this build target.
pub fn current_platform() -> Option<&'static str> {
    #[cfg(all(target_os = "android", target_arch = "aarch64"))]
    {
        Some("android-arm64")
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("windows-x64")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some("linux-x64")
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("macos-arm64")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("macos-x64")
    }
    #[cfg(not(any(
        all(target_os = "android", target_arch = "aarch64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
    )))]
    {
        None
    }
}

/// Expected binary filename inside the platform zip archive.
pub fn binary_filename() -> &'static str {
    if cfg!(target_os = "windows") {
        "nako-desktop-rune.exe"
    } else {
        "nako-desktop-rune"
    }
}

pub fn auto_update_disabled() -> bool {
    matches!(
        std::env::var("NAKO_DESKTOP_NO_AUTO_UPDATE").as_deref(),
        Ok("1" | "true" | "TRUE")
    )
}

pub fn manifest_url() -> String {
    if let Ok(url) = std::env::var("NAKO_DESKTOP_UPDATE_URL")
        && !url.trim().is_empty()
    {
        return url;
    }
    if current_version().contains('-') {
        CANARY_MANIFEST_URL.to_owned()
    } else {
        STABLE_MANIFEST_URL.to_owned()
    }
}

fn active_pubkey() -> String {
    if let Ok(key) = std::env::var("NAKO_DESKTOP_UPDATE_PUBKEY")
        && !key.trim().is_empty()
    {
        return key;
    }
    DEFAULT_PUBKEY_B64.to_owned()
}

#[derive(Debug, Deserialize)]
pub struct ReleaseManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub platforms: HashMap<String, PlatformAsset>,
}

#[derive(Debug, Deserialize)]
pub struct PlatformAsset {
    #[serde(default)]
    pub version: Option<String>,
    pub url: String,
    pub signature: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone)]
pub enum CheckOutcome {
    UpToDate,
    Ready {
        version: String,
        notes: Option<String>,
        staged_path: PathBuf,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum PreIdent<'a> {
    Num(u64),
    Str(&'a str),
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, Vec<PreIdent<'_>>)> {
    let trimmed = raw
        .trim()
        .strip_prefix('v')
        .or_else(|| raw.trim().strip_prefix('V'))
        .unwrap_or(raw.trim());
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let pre_idents = match pre {
        Some(p) if !p.is_empty() => p
            .split('.')
            .map(|id| match id.parse::<u64>() {
                Ok(n) => PreIdent::Num(n),
                Err(_) => PreIdent::Str(id),
            })
            .collect(),
        _ => Vec::new(),
    };
    Some((major, minor, patch, pre_idents))
}

/// Compare supported release versions by SemVer precedence, ignoring build metadata.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    let (Some((cmaj, cmin, cpat, cpre)), Some((maj, min, pat, pre))) =
        (parse_semver(candidate), parse_semver(current))
    else {
        return false;
    };
    match (cmaj, cmin, cpat).cmp(&(maj, min, pat)) {
        Ordering::Greater => return true,
        Ordering::Less => return false,
        Ordering::Equal => {}
    }
    match (cpre.is_empty(), pre.is_empty()) {
        (true, true) => false,
        (true, false) => true,  // stable > prerelease
        (false, true) => false, // prerelease < stable
        (false, false) => {
            for (a, b) in cpre.iter().zip(pre.iter()) {
                let ord = match (a, b) {
                    (PreIdent::Num(x), PreIdent::Num(y)) => x.cmp(y),
                    (PreIdent::Num(_), PreIdent::Str(_)) => Ordering::Less,
                    (PreIdent::Str(_), PreIdent::Num(_)) => Ordering::Greater,
                    (PreIdent::Str(x), PreIdent::Str(y)) => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord == Ordering::Greater;
                }
            }
            cpre.len() > pre.len()
        }
    }
}

fn decode_maybe_b64_text(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.starts_with("untrusted comment:") {
        return Ok(trimmed.to_owned());
    }
    let decoded = B64
        .decode(trimmed.as_bytes())
        .map_err(|e| format!("Invalid base64 encoding: {e}"))?;
    String::from_utf8(decoded).map_err(|e| format!("Invalid UTF-8 text: {e}"))
}

/// Verify a minisign signature (base64-wrapped or raw `.minisig` text) over `data`
/// against a minisign public key (base64-wrapped or raw `.pub` text). When both the signed
/// `version:<v>` field and `expected_version` are present, they must match.
pub fn verify_minisign_signature(
    data: &[u8],
    signature_raw: &str,
    pubkey_raw: &str,
    expected_version: Option<&str>,
) -> Result<(), String> {
    let pubkey_text = decode_maybe_b64_text(pubkey_raw)?;
    let sig_text = decode_maybe_b64_text(signature_raw)?;

    let pk = PublicKey::decode(&pubkey_text)
        .map_err(|e| format!("Invalid updater public key: {e}"))?;
    let sig = Signature::decode(&sig_text)
        .map_err(|e| format!("Invalid update signature: {e}"))?;
    pk.verify(data, &sig, false)
        .map_err(|e| format!("Update signature verification failed: {e}"))?;
    if let Some(expected) = expected_version
        && let Some(signed_ver) = sig
            .trusted_comment()
            .split('\t')
            .find_map(|part| part.strip_prefix("version:"))
        && signed_ver.trim() != expected.trim()
    {
        return Err(format!(
            "Signed version mismatch (manifest {expected}, signature {signed_ver})"
        ));
    }
    Ok(())
}

fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let slice: [u8; 2] = buf.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(slice))
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let slice: [u8; 4] = buf.get(off..off + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(slice))
}

struct ZipEntry<'a> {
    name: &'a str,
    method: u16,
    expected_crc: u32,
    comp_size: usize,
    uncomp_size: usize,
    local_offset: usize,
    external_attrs: u32,
}

fn parse_zip_entries(zip: &[u8]) -> Result<Vec<ZipEntry<'_>>, String> {
    if zip.len() < 22 {
        return Err("Update archive is too small to be a valid zip".into());
    }
    let search_start = zip.len().saturating_sub(22 + 65_535);
    let eocd_pos = (search_start..=zip.len() - 22)
        .rev()
        .find(|&pos| read_u32_le(zip, pos) == Some(0x0605_4b50))
        .ok_or_else(|| "Update zip is missing end-of-central-directory record".to_owned())?;

    let entry_count = read_u16_le(zip, eocd_pos + 10)
        .ok_or_else(|| "Truncated zip EOCD".to_owned())? as usize;
    let cd_size = read_u32_le(zip, eocd_pos + 12)
        .ok_or_else(|| "Truncated zip EOCD".to_owned())? as usize;
    let cd_offset = read_u32_le(zip, eocd_pos + 16)
        .ok_or_else(|| "Truncated zip EOCD".to_owned())? as usize;

    let cd_end = cd_offset
        .checked_add(cd_size)
        .ok_or_else(|| "Zip central directory overflow".to_owned())?;
    if cd_end > eocd_pos {
        return Err("Zip central directory extends past EOCD".into());
    }

    let mut entries = Vec::with_capacity(entry_count.min(4096));
    let mut pos = cd_offset;
    for _ in 0..entry_count {
        if pos + 46 > cd_end || read_u32_le(zip, pos) != Some(0x0201_4b50) {
            return Err("Corrupt zip central directory header".into());
        }
        let method = read_u16_le(zip, pos + 10).unwrap_or(u16::MAX);
        let expected_crc = read_u32_le(zip, pos + 16).unwrap_or(0);
        let comp_size = read_u32_le(zip, pos + 20).unwrap_or(0) as usize;
        let uncomp_size = read_u32_le(zip, pos + 24).unwrap_or(0) as usize;
        let name_len = read_u16_le(zip, pos + 28).unwrap_or(0) as usize;
        let extra_len = read_u16_le(zip, pos + 30).unwrap_or(0) as usize;
        let comment_len = read_u16_le(zip, pos + 32).unwrap_or(0) as usize;
        let external_attrs = read_u32_le(zip, pos + 38).unwrap_or(0);
        let local_offset = read_u32_le(zip, pos + 42).unwrap_or(0) as usize;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        let next_pos = name_end + extra_len + comment_len;
        if next_pos > cd_end {
            return Err("Truncated zip central directory entry".into());
        }
        let name = std::str::from_utf8(&zip[name_start..name_end])
            .map_err(|_| "Zip entry name is not valid UTF-8".to_owned())?;
        pos = next_pos;

        entries.push(ZipEntry {
            name,
            method,
            expected_crc,
            comp_size,
            uncomp_size,
            local_offset,
            external_attrs,
        });
    }
    Ok(entries)
}

fn decompress_zip_entry(
    zip: &[u8],
    entry: &ZipEntry<'_>,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if entry.uncomp_size > max_bytes {
        return Err("Update archive exceeds safety size limit".into());
    }
    if entry.local_offset + 30 > zip.len()
        || read_u32_le(zip, entry.local_offset) != Some(0x0403_4b50)
    {
        return Err("Corrupt zip local file header".into());
    }
    let l_name_len = read_u16_le(zip, entry.local_offset + 26).unwrap_or(0) as usize;
    let l_extra_len = read_u16_le(zip, entry.local_offset + 28).unwrap_or(0) as usize;
    let data_start = entry.local_offset + 30 + l_name_len + l_extra_len;
    let data_end = data_start
        .checked_add(entry.comp_size)
        .ok_or_else(|| "Zip entry offset overflow".to_owned())?;
    if data_end > zip.len() {
        return Err("Truncated zip entry payload".into());
    }
    let payload = &zip[data_start..data_end];
    let out = match entry.method {
        0 => payload.to_vec(),
        8 => {
            let decoder = DeflateDecoder::new(payload);
            let mut out = Vec::with_capacity(entry.uncomp_size.min(64 * 1024 * 1024));
            decoder
                .take((max_bytes as u64) + 1)
                .read_to_end(&mut out)
                .map_err(|e| format!("Failed to decompress update entry: {e}"))?;
            out
        }
        other => return Err(format!("Unsupported zip compression method: {other}")),
    };
    if out.len() != entry.uncomp_size {
        return Err(format!(
            "Update entry size mismatch (expected {}, got {})",
            entry.uncomp_size,
            out.len()
        ));
    }
    let actual_crc = crc32fast::hash(&out);
    if actual_crc != entry.expected_crc {
        return Err("Update entry CRC-32 mismatch".into());
    }
    Ok(out)
}

/// Extract a single binary entry from a standard ZIP archive using its Central Directory,
/// verifying both uncompressed length and CRC-32.
pub fn extract_zip_binary(zip: &[u8], expected_name: &str) -> Result<Vec<u8>, String> {
    let entries = parse_zip_entries(zip)?;
    for entry in &entries {
        if entry.name.ends_with('/') {
            continue;
        }
        let base = entry.name.rsplit('/').next().unwrap_or(entry.name);
        if base != expected_name {
            continue;
        }
        return decompress_zip_entry(zip, entry, MAX_ARCHIVE_BYTES);
    }

    Err(format!(
        "Update archive did not contain `{expected_name}`"
    ))
}

fn find_app_bundle_prefix<'a>(entries: &[ZipEntry<'a>], expected_bin_name: &str) -> Option<&'a str> {
    let expected_suffix = format!("/Contents/MacOS/{expected_bin_name}");
    for entry in entries {
        if let Some(bundle_name) = entry.name.strip_suffix(&expected_suffix)
            && !bundle_name.is_empty()
            && !bundle_name.contains('/')
            && bundle_name.to_ascii_lowercase().ends_with(".app")
        {
            return Some(bundle_name);
        }
    }
    None
}

fn validate_bundle_rel_path(rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return Err(format!("Invalid path in update bundle: `{rel}`"));
    }
    let mut out = PathBuf::new();
    for part in rel.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(format!("Unsafe path component in update bundle: `{rel}`"));
        }
        out.push(part);
    }
    Ok(out)
}

/// Extract a macOS `<Name>.app/` bundle from a verified ZIP archive into `dest_dir`,
/// applying Unix file modes and checking paths, CRC-32 checksums and the presence of
/// `Contents/MacOS/<expected_bin_name>`.
pub fn extract_zip_app_bundle(
    zip: &[u8],
    dest_dir: &Path,
    expected_bin_name: &str,
) -> Result<(), String> {
    let entries = parse_zip_entries(zip)?;
    let Some(bundle_name) = find_app_bundle_prefix(&entries, expected_bin_name) else {
        return Err(format!(
            "Update archive did not contain a macOS .app bundle with `{expected_bin_name}`"
        ));
    };
    let prefix = format!("{bundle_name}/");

    fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Failed creating staged app bundle directory: {e}"))?;

    let mut total_bytes: usize = 0;
    for entry in &entries {
        let Some(rest) = entry.name.strip_prefix(&prefix) else {
            continue;
        };
        if rest.is_empty() {
            continue;
        }
        let file_type = (entry.external_attrs >> 16) & 0o170000;
        if file_type == 0o120000 {
            return Err(format!(
                "Refusing symlink inside update bundle: `{}`",
                entry.name
            ));
        }
        if let Some(dir_rel) = rest.strip_suffix('/') {
            let rel_path = validate_bundle_rel_path(dir_rel)?;
            fs::create_dir_all(dest_dir.join(rel_path))
                .map_err(|e| format!("Failed creating bundle subdirectory: {e}"))?;
            continue;
        }

        let rel_path = validate_bundle_rel_path(rest)?;
        let remaining = MAX_ARCHIVE_BYTES.saturating_sub(total_bytes);
        let data = decompress_zip_entry(zip, entry, remaining)?;
        total_bytes = total_bytes.saturating_add(data.len());

        let out_path = dest_dir.join(&rel_path);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating bundle parent directory: {e}"))?;
        }
        fs::write(&out_path, &data)
            .map_err(|e| format!("Failed writing bundle file `{}`: {e}", rel_path.display()))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let raw_mode = (entry.external_attrs >> 16) & 0o777;
            let mode = if raw_mode != 0 { raw_mode } else { 0o644 };
            fs::set_permissions(&out_path, fs::Permissions::from_mode(mode)).map_err(|e| {
                format!(
                    "Failed setting permissions on bundle file `{}`: {e}",
                    rel_path.display()
                )
            })?;
        }
    }

    let bin_path = dest_dir
        .join("Contents")
        .join("MacOS")
        .join(expected_bin_name);
    if !bin_path.is_file() {
        return Err(format!(
            "Extracted app bundle is missing Contents/MacOS/{expected_bin_name}"
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("Failed marking bundled executable runnable: {e}"))?;
    }
    Ok(())
}

/// If `exe` sits at `<dir>/<Name>.app/Contents/MacOS/<bin>`, returns `<dir>/<Name>.app`.
pub fn macos_app_bundle(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let ext = bundle_dir.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("app") {
        Some(bundle_dir.to_path_buf())
    } else {
        None
    }
}

fn remove_path(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn sanitize_version_for_filename(version: &str) -> String {
    version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn old_binary_path(exe: &Path) -> PathBuf {
    let mut os = exe.as_os_str().to_os_string();
    os.push(".old");
    PathBuf::from(os)
}

fn check_dir_writable(dir: &Path) -> Result<(), String> {
    let probe = dir.join(format!(".nako-update-probe-{}", std::process::id()));
    fs::write(&probe, b"").map_err(|e| {
        format!(
            "Install folder `{}` isn't writable ({e}); move the app to a writable folder to auto-update",
            dir.display()
        )
    })?;
    let _ = fs::remove_file(&probe);
    Ok(())
}

pub fn cleanup_dir_artifacts(target: &Path) {
    let old = old_binary_path(target);
    if old.exists() {
        for _ in 0..8 {
            if remove_path(&old).is_ok() || !old.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    let old_prefix = target
        .file_name()
        .map(|name| format!("{}.old.", name.to_string_lossy()));
    if let Some(dir) = target.parent()
        && let Ok(entries) = fs::read_dir(dir)
    {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if (s.starts_with(".nako-update-") && s.ends_with(".part"))
                || old_prefix.as_deref().is_some_and(|p| s.starts_with(p))
            {
                let _ = remove_path(&entry.path());
            }
        }
    }
}

/// Best-effort cleanup of `<target>.old` left behind by a previous Windows or macOS
/// `.app` swap and any interrupted `.part` staging files/directories.
pub fn cleanup_old_binary() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    cleanup_dir_artifacts(&exe);
    if let Some(bundle) = macos_app_bundle(&exe) {
        cleanup_dir_artifacts(&bundle);
    }
}

/// For a newer release, reuse a matching staged build or download, verify and stage
/// the binary, macOS bundle or Android APK.
#[allow(clippy::too_many_arguments)]
pub async fn check_and_stage_for(
    client: &reqwest::Client,
    manifest_url: &str,
    pubkey: &str,
    platform: &str,
    current_ver: &str,
    target_exe: &Path,
    expected_bin_name: &str,
    already_staged: Option<(&str, &Path)>,
    on_downloading: impl FnOnce(String),
) -> Result<CheckOutcome, String> {
    let resp = client
        .get(manifest_url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|e| format!("Couldn't check for updates: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Update check returned HTTP {}", status.as_u16()));
    }
    let manifest: ReleaseManifest = resp
        .json()
        .await
        .map_err(|e| format!("Invalid update manifest: {e}"))?;

    let Some(asset) = manifest.platforms.get(platform) else {
        return Ok(CheckOutcome::UpToDate);
    };
    let candidate = asset
        .version
        .as_deref()
        .unwrap_or(manifest.version.as_str())
        .trim();
    if !is_newer(candidate, current_ver) {
        return Ok(CheckOutcome::UpToDate);
    }
    let notes = asset.notes.clone().or(manifest.notes);

    if let Some((staged_ver, staged_path)) = already_staged
        && staged_ver == candidate
        && staged_path.exists()
    {
        return Ok(CheckOutcome::Ready {
            version: candidate.to_owned(),
            notes,
            staged_path: staged_path.to_path_buf(),
        });
    }

    let target_bundle = macos_app_bundle(target_exe);
    let exe_dir = target_exe
        .parent()
        .ok_or_else(|| "Couldn't locate install folder".to_owned())?;
    let install_dir = target_bundle
        .as_deref()
        .and_then(Path::parent)
        .unwrap_or(exe_dir);
    check_dir_writable(install_dir)?;

    let safe_ver = sanitize_version_for_filename(candidate);

    // Android can restart the process while the user grants install permission.
    // Reuse the private cache only after verifying it against this release.
    let apk = platform == "android-arm64";
    if apk
        && let Ok(bytes) = fs::read(target_exe)
        && verify_minisign_signature(&bytes, &asset.signature, pubkey, Some(candidate)).is_ok()
    {
        return Ok(CheckOutcome::Ready {
            version: candidate.to_owned(),
            notes,
            staged_path: target_exe.to_owned(),
        });
    }

    on_downloading(candidate.to_owned());

    let mut dl = client
        .get(&asset.url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|e| format!("Couldn't download update: {e}"))?;
    if !dl.status().is_success() {
        return Err(format!(
            "Update download returned HTTP {}",
            dl.status().as_u16()
        ));
    }
    let mut zip_bytes = Vec::new();
    while let Some(chunk) = dl
        .chunk()
        .await
        .map_err(|e| format!("Failed reading update download: {e}"))?
    {
        if zip_bytes.len() + chunk.len() > MAX_ARCHIVE_BYTES {
            return Err("Downloaded update exceeds safety size limit".into());
        }
        zip_bytes.extend_from_slice(&chunk);
    }
    if let Some(expected_size) = asset.size
        && zip_bytes.len() as u64 != expected_size
    {
        return Err(format!(
            "Update download size mismatch (expected {expected_size}, got {})",
            zip_bytes.len()
        ));
    }
    if let Some(ref expected_sha) = asset.sha256 {
        let mut hasher = Sha256::new();
        hasher.update(&zip_bytes);
        let actual_sha = format!("{:x}", hasher.finalize());
        if !actual_sha.eq_ignore_ascii_case(expected_sha.trim()) {
            return Err("Update SHA-256 checksum mismatch".into());
        }
    }

    // Verify cryptographic signature BEFORE parsing or extracting the archive.
    verify_minisign_signature(&zip_bytes, &asset.signature, pubkey, Some(candidate))?;

    if apk {
        let part = target_exe.with_extension("part");
        fs::write(&part, &zip_bytes)
            .and_then(|()| fs::rename(&part, target_exe))
            .map_err(|e| format!("Couldn't save Android update: {e}"))?;
        return Ok(CheckOutcome::Ready {
            version: candidate.to_owned(),
            notes,
            staged_path: target_exe.to_owned(),
        });
    }

    let stage_as_bundle = target_bundle.is_some()
        && parse_zip_entries(&zip_bytes)
            .ok()
            .and_then(|entries| find_app_bundle_prefix(&entries, expected_bin_name).map(|_| ()))
            .is_some();

    let (stage_dir, staged_path) = if stage_as_bundle {
        let part_path = install_dir.join(format!(".nako-update-{safe_ver}.app.part"));
        let staged_path = install_dir.join(format!(".nako-update-{safe_ver}.app.new"));
        let _ = remove_path(&part_path);
        if let Err(e) = extract_zip_app_bundle(&zip_bytes, &part_path, expected_bin_name) {
            let _ = remove_path(&part_path);
            return Err(e);
        }
        let _ = remove_path(&staged_path);
        fs::rename(&part_path, &staged_path)
            .map_err(|e| format!("Failed finalizing staged app bundle: {e}"))?;
        (install_dir, staged_path)
    } else {
        if exe_dir != install_dir {
            check_dir_writable(exe_dir)?;
        }
        let binary = extract_zip_binary(&zip_bytes, expected_bin_name)?;
        let part_path = exe_dir.join(format!(".nako-update-{safe_ver}.part"));
        let staged_path = exe_dir.join(format!(".nako-update-{safe_ver}.new"));
        let _ = remove_path(&part_path);
        fs::write(&part_path, &binary)
            .map_err(|e| format!("Failed writing staged update: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&part_path, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("Failed marking staged update executable: {e}"))?;
        }
        fs::rename(&part_path, &staged_path)
            .map_err(|e| format!("Failed finalizing staged update: {e}"))?;
        (exe_dir, staged_path)
    };

    // Clean up any older staged `.new` files or app bundles for superseded versions.
    if let Ok(entries) = fs::read_dir(stage_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p != staged_path
                && let Some(name) = p.file_name().and_then(|n| n.to_str())
                && name.starts_with(".nako-update-")
                && name.ends_with(".new")
            {
                let _ = remove_path(&p);
            }
        }
    }

    Ok(CheckOutcome::Ready {
        version: candidate.to_owned(),
        notes,
        staged_path,
    })
}

/// Check for and stage an update for the currently running binary.
pub async fn check_and_stage(
    already_staged: Option<(&str, &Path)>,
    on_downloading: impl FnOnce(String),
) -> Result<CheckOutcome, String> {
    let Some(platform) = current_platform() else {
        return Ok(CheckOutcome::UpToDate);
    };
    #[cfg(target_os = "android")]
    let target_exe = std::env::temp_dir().join("update.apk");
    #[cfg(not(target_os = "android"))]
    let target_exe = std::env::current_exe()
        .map_err(|e| format!("Couldn't resolve running executable path: {e}"))?;
    let client = reqwest::Client::builder()
        .user_agent(format!("NakoDesktop/{} (Rune)", current_version()))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("Failed creating HTTP client: {e}"))?;
    check_and_stage_for(
        &client,
        &manifest_url(),
        &active_pubkey(),
        platform,
        current_version(),
        &target_exe,
        binary_filename(),
        already_staged,
        on_downloading,
    )
    .await
}

#[cfg(target_os = "windows")]
fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..8 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(50));
        }
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => last_err = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::PermissionDenied, "rename failed")
    }))
}

/// Replace the executable. Windows moves the running file aside first and attempts to
/// restore it if the replacement fails.
pub fn swap_binary(staged_path: &Path, target_exe: &Path) -> Result<(), String> {
    if !staged_path.exists() {
        return Err("Staged update file is missing; check for updates again".into());
    }
    #[cfg(target_os = "windows")]
    {
        let old = old_binary_path(target_exe);
        if old.exists() {
            let _ = fs::remove_file(&old);
        }
        let backup = if old.exists() {
            let mut os = target_exe.as_os_str().to_os_string();
            os.push(format!(".old.{}", std::process::id()));
            PathBuf::from(os)
        } else {
            old
        };
        rename_with_retry(target_exe, &backup)
            .map_err(|e| format!("Couldn't move running executable aside: {e}"))?;
        if let Err(e) = rename_with_retry(staged_path, target_exe) {
            let _ = rename_with_retry(&backup, target_exe);
            return Err(format!("Couldn't move new executable into place: {e}"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(staged_path, target_exe)
            .map_err(|e| format!("Couldn't replace executable: {e}"))?;
    }
    Ok(())
}

/// Replace the macOS bundle in two renames. If the second fails, try to restore the old bundle.
pub fn swap_app_bundle(staged_bundle: &Path, target_bundle: &Path) -> Result<(), String> {
    if !staged_bundle.is_dir() {
        return Err("Staged app bundle is missing; check for updates again".into());
    }
    let old = old_binary_path(target_bundle);
    if old.exists() {
        let _ = remove_path(&old);
    }
    fs::rename(target_bundle, &old)
        .map_err(|e| format!("Couldn't move running app bundle aside: {e}"))?;
    if let Err(e) = fs::rename(staged_bundle, target_bundle) {
        let _ = fs::rename(&old, target_bundle);
        return Err(format!("Couldn't move new app bundle into place: {e}"));
    }
    let _ = remove_path(&old);
    Ok(())
}

/// Swap `staged_path` into `target_exe` (or its enclosing macOS `.app` bundle)
/// and return the pre-swap path to relaunch once this process finishes tearing down.
pub fn apply_update_for(staged_path: &Path, target_exe: &Path) -> Result<RelaunchTarget, String> {
    if staged_path.is_dir()
        && let Some(target_bundle) = macos_app_bundle(target_exe)
    {
        swap_app_bundle(staged_path, &target_bundle)?;
        return Ok(RelaunchTarget {
            exe: target_exe.to_path_buf(),
            bundle: Some(target_bundle),
        });
    }
    swap_binary(staged_path, target_exe)?;
    Ok(RelaunchTarget {
        exe: target_exe.to_path_buf(),
        bundle: None,
    })
}

/// Apply the staged update to the running installation and queue a relaunch to run
/// from Rune's exit hook after windows and tray icons are torn down.
pub fn prepare_update_relaunch(staged_path: &Path) -> Result<(), String> {
    // Capture the executable path BEFORE swapping: on Linux `/proc/self/exe`
    // acquires a ` (deleted)` suffix once the binary is replaced.
    let target_exe = std::env::current_exe()
        .map_err(|e| format!("Couldn't resolve running executable path: {e}"))?;
    let target = apply_update_for(staged_path, &target_exe)?;
    *PENDING_RELAUNCH.lock().unwrap_or_else(|e| e.into_inner()) = Some(target);
    Ok(())
}

/// Spawn the replaced app configured to wait for `wait_pid` via Rune's
/// `RUNE_RELAUNCH_AFTER` handoff before opening its window.
pub fn spawn_relaunched(
    target: &RelaunchTarget,
    args: &[OsString],
    wait_pid: u32,
) -> Result<(), String> {
    let pid = wait_pid.to_string();
    #[cfg(target_os = "macos")]
    if let Some(ref bundle) = target.bundle {
        let mut open = Command::new("/usr/bin/open");
        open.arg("-n")
            .arg(bundle)
            .arg("--env")
            .arg(format!("{RELAUNCH_AFTER_ENV}={pid}"))
            .env_remove(RELAUNCH_AFTER_ENV)
            .env_remove(INSTANCE_HANDED_ENV)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if !args.is_empty() {
            open.arg("--args").args(args);
        }
        if let Ok(status) = open.status()
            && status.success()
        {
            return Ok(());
        }
    }

    let mut cmd = Command::new(&target.exe);
    cmd.args(args)
        .env_remove(RELAUNCH_AFTER_ENV)
        .env_remove(INSTANCE_HANDED_ENV)
        .env(RELAUNCH_AFTER_ENV, &pid)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(dir) = std::env::current_dir() {
        cmd.current_dir(dir);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        let flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
        let mut last_err = None;
        for attempt in 0..8 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(100));
            }
            cmd.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB);
            if cmd.spawn().is_ok() {
                return Ok(());
            }
            cmd.creation_flags(flags);
            match cmd.spawn() {
                Ok(_) => return Ok(()),
                Err(e) => last_err = Some(e),
            }
        }
        Err(format!(
            "Installed update, but failed to relaunch: {}",
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown error".into())
        ))
    }

    #[cfg(not(target_os = "windows"))]
    {
        cmd.spawn()
            .map(drop)
            .map_err(|e| format!("Installed update, but failed to relaunch: {e}"))
    }
}

/// Runs from Rune's `fast_exit` hook (and as a fallback after `App::run`) to spawn
/// a pending updated binary once windows and tray icons are gone.
pub fn finish_pending_relaunch() {
    let Some(target) = PENDING_RELAUNCH
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    else {
        return;
    };
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if let Err(e) = spawn_relaunched(&target, &args, std::process::id()) {
        eprintln!("nako-desktop-rune: {e}");
    }
}
