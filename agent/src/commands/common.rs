//! Helpers shared by the group commands.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::{Ctx, Outcome};
use crate::manifest::{self, Manifest, ManifestContainer};
use crate::podman::{Exec, group_state};
use crate::process::TAIL_LINES;
use crate::protocol::{ErrorCode, GroupState};
use crate::quadlet::{GROUP_LABEL, belongs_to_group, service_name};

/// Unit files in the Quadlet dir rendered for `group_id`: name → content.
pub fn group_unit_files(quadlet_dir: &Path, group_id: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(entries) = std::fs::read_dir(quadlet_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.')
            || !(name.ends_with(".container")
                || name.ends_with(".network")
                || name.ends_with(".volume"))
        {
            continue;
        }
        if let Ok(content) = std::fs::read_to_string(entry.path())
            && belongs_to_group(&content, group_id)
        {
            out.insert(name, content);
        }
    }
    out
}

/// Value of `Key=` lines in a unit file.
pub fn unit_values<'a>(content: &'a str, key: &str) -> Vec<&'a str> {
    content
        .lines()
        .filter_map(|l| l.strip_prefix(key)?.strip_prefix('='))
        .collect()
}

/// Container services of the given unit files.
pub fn container_services(files: &BTreeMap<String, String>) -> Vec<String> {
    files
        .keys()
        .filter(|n| n.ends_with(".container"))
        .map(|n| service_name(n))
        .collect()
}

/// The deployed manifest, or one reconstructed from unit files when it is missing.
pub fn manifest_or_units(ctx: &Ctx, group_id: &str) -> Option<Manifest> {
    if let Some(m) = manifest::load(&ctx.paths, group_id) {
        return Some(m);
    }
    let files = group_unit_files(&ctx.paths.quadlet_dir, group_id);
    let containers: Vec<ManifestContainer> = files
        .iter()
        .filter(|(n, _)| n.ends_with(".container"))
        .filter_map(|(n, content)| {
            let label = format!("{}=", crate::quadlet::CONTAINER_LABEL);
            let name = unit_values(content, "Label")
                .into_iter()
                .find_map(|v| v.strip_prefix(&label))?
                .to_string();
            Some(ManifestContainer {
                name,
                service: service_name(n),
                memory_max_mb: 0,
                exclude_from_health: false,
            })
        })
        .collect();
    if containers.is_empty() {
        return None;
    }
    Some(Manifest {
        id: group_id.to_string(),
        revision: String::new(),
        env_network: String::new(),
        stopped: false,
        containers,
        secrets: Vec::new(),
    })
}

pub async fn current_state(ex: &Exec<'_>, manifest: &Manifest) -> GroupState {
    let ps = ex
        .ps(&format!("{GROUP_LABEL}={}", manifest.id))
        .await
        .unwrap_or_default();
    let units = ex.show_units(&manifest.services()).await;
    group_state(manifest, &ps, &units)
}

pub fn remove_unit_files(quadlet_dir: &Path, names: impl IntoIterator<Item = impl AsRef<str>>) {
    for name in names {
        let _ = std::fs::remove_file(quadlet_dir.join(name.as_ref()));
    }
}

/// Last lines of a file (the command log).
pub fn file_tail(path: &Path, lines: usize) -> Vec<String> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&bytes);
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

pub fn log_tail(ctx: &Ctx) -> Vec<String> {
    file_tail(&ctx.log_file(), TAIL_LINES)
}

/// Failure with the command log's tail.
pub fn fail(ctx: &Ctx, code: ErrorCode, message: impl Into<String>) -> Outcome {
    let message = message.into();
    crate::podman::append_log(&ctx.log_file(), &format!("error: {message}"));
    Outcome::fail(code, message, log_tail(ctx))
}

/// An `Exec` that ignores the command's cancellation and deadline, for cleanup and rollback.
pub fn detached<'a>(token: &'a CancellationToken, log: &'a Path, timeout: Duration) -> Exec<'a> {
    Exec {
        deadline: tokio::time::Instant::now() + timeout,
        cancel: token,
        log_file: Some(log),
    }
}
