//! Agent configuration and filesystem layout.
//!
//! Two files, both written at install:
//! - `/etc/clify/policy.toml` (root-owned, read-only for the agent): see `policy.rs`.
//! - `~/.config/clify/agent.toml` (owned by `deployer`, mode 0600): control URL and agent token.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub const POLICY_PATH: &str = "/etc/clify/policy.toml";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct AgentConfig {
    /// Public origin of the control plane Worker, e.g. `https://clify.example.com`.
    pub control_url: String,
    pub server_id: String,
    pub agent_token: String,
}

impl AgentConfig {
    pub fn load(path: &std::path::Path) -> anyhow::Result<Self> {
        use anyhow::Context as _;
        let text = std::fs::read_to_string(path).with_context(|| {
            format!(
                "reading {} (run `clify-agent enroll` first)",
                path.display()
            )
        })?;
        toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))
    }
}

/// Paths under the `deployer` user's home. All created on start.
#[derive(Debug, Clone)]
pub struct Paths {
    pub config_file: PathBuf,
    /// `~/.local/share/clify`
    pub data_dir: PathBuf,
    /// Full output of each command: `<data_dir>/logs/<command id>.log`, pruned after 14 days.
    pub log_dir: PathBuf,
    /// Scratch space for builds and backups: `<data_dir>/work`.
    pub work_dir: PathBuf,
    /// Quadlet units: `~/.config/containers/systemd`.
    pub quadlet_dir: PathBuf,
}

impl Paths {
    pub fn from_home(home: PathBuf) -> Self {
        let data_dir = home.join(".local/share/clify");
        Self {
            config_file: home.join(".config/clify/agent.toml"),
            log_dir: data_dir.join("logs"),
            work_dir: data_dir.join("work"),
            quadlet_dir: home.join(".config/containers/systemd"),
            data_dir,
        }
    }

    pub fn from_env() -> anyhow::Result<Self> {
        let home = std::env::var_os("HOME").ok_or_else(|| anyhow::anyhow!("HOME is not set"))?;
        Ok(Self::from_home(PathBuf::from(home)))
    }
}
