//! Wire protocol between the agent and its Server Durable Object.
//!
//! Mirrors `packages/protocol/src/index.ts`. Both sides decode every file in
//! `packages/protocol/fixtures`; change the two together.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u8 = 1;

// ---------------------------------------------------------------------------
// Deploy spec
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Healthcheck {
    pub test: Vec<String>,
    pub interval_sec: u32,
    pub timeout_sec: u32,
    pub retries: u32,
    pub start_period_sec: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mount {
    pub volume: String,
    pub target: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMount {
    pub target: String,
    pub content_base64: String,
    pub is_directory: bool,
    pub mode: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortBinding {
    pub container_port: u16,
    pub host_port: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DependencyCondition {
    Started,
    Healthy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dependency {
    pub name: String,
    pub condition: DependencyCondition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OomPriority {
    Database,
    App,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Restart {
    Always,
    OnFailure,
    No,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compose_name: Option<String>,
    pub image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entrypoint: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub env: BTreeMap<String, String>,
    pub secret_env: BTreeMap<String, String>,
    pub files: Vec<FileMount>,
    pub mounts: Vec<Mount>,
    pub ports: Vec<PortBinding>,
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub healthcheck: Option<Healthcheck>,
    pub depends_on: Vec<Dependency>,
    pub memory_max_mb: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpus: Option<f64>,
    pub oom_priority: OomPriority,
    pub cap_add: Vec<String>,
    pub read_only_rootfs: bool,
    pub restart: Restart,
    pub exclude_from_health: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Volume {
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupKind {
    App,
    Service,
    Database,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: String,
    pub kind: GroupKind,
    pub revision: String,
    pub env_network: String,
    pub containers: Vec<Container>,
    pub volumes: Vec<Volume>,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Target {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub path_style: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DatabaseEngine {
    Postgresql,
    Redis,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildSource {
    pub tarball_url: String,
    pub token: String,
    pub commit_sha: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildCommand {
    pub group_id: String,
    pub source: BuildSource,
    pub dockerfile: String,
    pub context: String,
    pub build_args: BTreeMap<String, String>,
    pub image_tag: String,
    pub timeout_sec: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployCommand {
    pub group: Group,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupRef {
    pub group_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveCommand {
    pub group_id: String,
    pub delete_volumes: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogsCommand {
    pub group_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    pub tail: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_sec: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupCommand {
    pub group_id: String,
    pub container: String,
    pub engine: DatabaseEngine,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub destination: S3Target,
    pub object_key: String,
    pub age_public_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreCommand {
    pub group_id: String,
    pub container: String,
    pub engine: DatabaseEngine,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub source: S3Target,
    pub object_key: String,
    pub age_identity: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupCommand {
    pub keep_images_per_group: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandLogCommand {
    pub command_id: String,
    pub tail: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TunnelCommand {
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag", rename_all = "lowercase")]
pub enum Command {
    Build(BuildCommand),
    Deploy(DeployCommand),
    Stop(GroupRef),
    Remove(RemoveCommand),
    Logs(LogsCommand),
    Health(GroupRef),
    Backup(BackupCommand),
    Restore(RestoreCommand),
    Cleanup(CleanupCommand),
    #[serde(rename = "commandLog")]
    Log(CommandLogCommand),
    Tunnel(TunnelCommand),
}

impl Command {
    pub fn tag(&self) -> &'static str {
        match self {
            Command::Build(_) => "build",
            Command::Deploy(_) => "deploy",
            Command::Stop(_) => "stop",
            Command::Remove(_) => "remove",
            Command::Logs(_) => "logs",
            Command::Health(_) => "health",
            Command::Backup(_) => "backup",
            Command::Restore(_) => "restore",
            Command::Cleanup(_) => "cleanup",
            Command::Log(_) => "commandLog",
            Command::Tunnel(_) => "tunnel",
        }
    }
}

// ---------------------------------------------------------------------------
// Frames: Server DO -> agent
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ServerFrame {
    #[serde(rename_all = "camelCase")]
    Welcome {
        v: u8,
        server_id: String,
        heartbeat_sec: u32,
    },
    #[serde(rename_all = "camelCase")]
    Command {
        v: u8,
        id: String,
        deadline_ms: i64,
        command: Box<Command>,
    },
    Cancel {
        v: u8,
        id: String,
    },
}

// ---------------------------------------------------------------------------
// Frames: agent -> Server DO
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub cpu_percent: f64,
    pub load1: f64,
    pub mem_total_mb: u64,
    pub mem_available_mb: u64,
    pub disk_total_mb: u64,
    pub disk_free_mb: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContainerRunState {
    Running,
    Starting,
    Exited,
    Failed,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContainerHealth {
    Healthy,
    Unhealthy,
    Starting,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContainerState {
    pub name: String,
    pub state: ContainerRunState,
    pub health: ContainerHealth,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupRunState {
    Running,
    Degraded,
    Stopped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupState {
    pub id: String,
    pub revision: String,
    pub state: GroupRunState,
    pub containers: Vec<ContainerState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    PolicyDenied,
    InsufficientMemory,
    Timeout,
    Cancelled,
    Invalid,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CommandError {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag", rename_all = "lowercase")]
pub enum ResultData {
    #[serde(rename_all = "camelCase")]
    Build {
        image: String,
        image_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Backup {
        object_key: String,
        size_bytes: u64,
        sha256: String,
    },
    Logs {
        lines: Vec<String>,
    },
    Health {
        group: GroupState,
    },
    None {},
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    OomKill,
    UnitFailed,
    DiskLow,
    PolicyViolation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AgentFrame {
    #[serde(rename_all = "camelCase")]
    Hello {
        v: u8,
        agent_version: String,
        hostname: String,
        os: String,
        kernel: String,
        podman_version: String,
        policy_hash: String,
        running: Vec<String>,
    },
    Heartbeat {
        v: u8,
        ts: i64,
        metrics: Metrics,
        groups: Vec<GroupState>,
    },
    Progress {
        v: u8,
        id: String,
        phase: String,
    },
    Result {
        v: u8,
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<CommandError>,
        tail: Vec<String>,
        data: ResultData,
    },
    #[serde(rename_all = "camelCase")]
    Event {
        v: u8,
        kind: EventKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        group_id: Option<String>,
        detail: String,
    },
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollRequest {
    pub enrollment_token: String,
    pub hostname: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollResponse {
    pub server_id: String,
    pub agent_token: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixtures() -> Vec<(String, serde_json::Value)> {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../packages/protocol/fixtures");
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&dir).expect("fixtures dir") {
            let path = entry.expect("entry").path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            let value: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            out.push((name, value));
        }
        assert!(!out.is_empty());
        out
    }

    #[test]
    fn every_fixture_round_trips() {
        for (name, value) in fixtures() {
            let encoded = if name.starts_with("agent.") {
                let frame: AgentFrame =
                    serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
                serde_json::to_value(frame).unwrap()
            } else {
                let frame: ServerFrame =
                    serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
                serde_json::to_value(frame).unwrap()
            };
            assert_eq!(encoded, value, "{name} changed after a round trip");
        }
    }
}
