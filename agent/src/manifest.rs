//! What the agent last deployed for each group: `<data_dir>/groups/<id>.json`.
//!
//! Written only after a deploy succeeds, so it always describes a revision that worked.
//! Heartbeats use it to know which containers a group should have.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::config::Paths;
use crate::quadlet::GroupPlan;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestContainer {
    pub name: String,
    pub service: String,
    pub memory_max_mb: u32,
    pub exclude_from_health: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub revision: String,
    pub env_network: String,
    /// Set by `stop`; cleared by the next deploy.
    pub stopped: bool,
    pub containers: Vec<ManifestContainer>,
    /// Podman secrets the deployed units reference.
    pub secrets: Vec<String>,
}

impl Manifest {
    pub fn from_plan(id: &str, revision: &str, env_network: &str, plan: &GroupPlan) -> Self {
        Self {
            id: id.to_string(),
            revision: revision.to_string(),
            env_network: env_network.to_string(),
            stopped: false,
            containers: plan
                .containers
                .iter()
                .map(|c| ManifestContainer {
                    name: c.name.clone(),
                    service: c.service.clone(),
                    memory_max_mb: c.memory_max_mb,
                    exclude_from_health: c.exclude_from_health,
                })
                .collect(),
            secrets: plan
                .containers
                .iter()
                .flat_map(|c| c.secrets.iter().map(|s| s.name.clone()))
                .collect(),
        }
    }

    pub fn services(&self) -> Vec<String> {
        self.containers.iter().map(|c| c.service.clone()).collect()
    }
}

pub fn dir(paths: &Paths) -> PathBuf {
    paths.data_dir.join("groups")
}

fn path(paths: &Paths, id: &str) -> PathBuf {
    dir(paths).join(format!("{id}.json"))
}

pub fn load(paths: &Paths, id: &str) -> Option<Manifest> {
    read(&path(paths, id))
}

fn read(path: &Path) -> Option<Manifest> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub fn save(paths: &Paths, manifest: &Manifest) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(manifest).expect("manifest serializes");
    crate::fsutil::write_atomic(&path(paths, &manifest.id), &bytes, 0o600)
}

pub fn delete(paths: &Paths, id: &str) {
    let _ = std::fs::remove_file(path(paths, id));
}

pub fn all(paths: &Paths) -> Vec<Manifest> {
    let Ok(entries) = std::fs::read_dir(dir(paths)) else {
        return Vec::new();
    };
    let mut out: Vec<Manifest> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| read(&e.path()))
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}
