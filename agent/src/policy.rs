//! Local policy enforced by the agent, whatever the control plane asks for.
//!
//! Lives at `/etc/clify/policy.toml`, owned by root, so a compromised control plane or
//! `deployer` account cannot change it.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct Policy {
    pub version: u32,
    /// Registry prefixes images may come from. `localhost/clify` covers local builds.
    pub allowed_registries: Vec<String>,
    /// Capabilities containers may add (they only apply inside the user namespace).
    pub allowed_cap_add: Vec<String>,
    pub max_container_memory_mb: u32,
    /// Memory cap for one build. Builds are refused when less than this is available.
    pub build_memory_max_mb: u32,
    /// Inclusive range for host ports bound to 127.0.0.1.
    pub host_port_range: (u16, u16),
}
