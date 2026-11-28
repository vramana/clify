//! Thin wrappers around `podman` and `systemctl --user`, and parsers for their output.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use serde::Deserialize;
use tokio::process::Command;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::commands::{Ctx, container_name};
use crate::manifest::Manifest;
use crate::process::{self, Output, ProcessError, RunOptions};
use crate::protocol::{
    ContainerHealth, ContainerRunState, ContainerState, GroupRunState, GroupState,
};

/// Deadline, cancellation and log file shared by the calls of one command.
#[derive(Clone, Copy)]
pub struct Exec<'a> {
    pub deadline: Instant,
    pub cancel: &'a CancellationToken,
    pub log_file: Option<&'a Path>,
}

impl<'a> Exec<'a> {
    pub fn from_ctx(ctx: &'a Ctx, log_file: &'a Path) -> Self {
        Self {
            deadline: ctx.deadline,
            cancel: &ctx.cancel,
            log_file: Some(log_file),
        }
    }

    pub async fn run(
        &self,
        program: &str,
        args: &[&str],
        stdin: Option<Vec<u8>>,
    ) -> Result<Output, ProcessError> {
        let mut command = Command::new(program);
        command.args(args);
        if let Some(log) = self.log_file {
            append_log(log, &format!("$ {program} {}", args.join(" ")));
        }
        process::run(
            command,
            RunOptions {
                deadline: self.deadline,
                cancel: self.cancel,
                log_file: self.log_file,
                stdin,
                capture_stdout: true,
            },
        )
        .await
    }

    pub async fn podman(&self, args: &[&str]) -> Result<Output, ProcessError> {
        self.run("podman", args, None).await
    }

    pub async fn systemctl(&self, args: &[&str]) -> Result<Output, ProcessError> {
        let mut full = vec!["--user"];
        full.extend_from_slice(args);
        self.run("systemctl", &full, None).await
    }

    pub async fn daemon_reload(&self) -> Result<Output, ProcessError> {
        self.systemctl(&["daemon-reload"]).await
    }

    /// Creates or replaces a podman secret; the value goes through stdin, never argv.
    pub async fn secret_create(&self, name: &str, value: &str) -> Result<Output, ProcessError> {
        self.run(
            "podman",
            &["secret", "create", "--replace", name, "-"],
            Some(value.as_bytes().to_vec()),
        )
        .await
    }

    /// `podman ps -a` for containers carrying `label` (`key` or `key=value`).
    pub async fn ps(&self, label: &str) -> Result<Vec<PsEntry>, ProcessError> {
        let filter = format!("label={label}");
        let out = self
            .podman(&["ps", "-a", "--format", "json", "--filter", &filter])
            .await?;
        Ok(parse_ps(&out.stdout).unwrap_or_else(|e| {
            tracing::warn!("cannot parse podman ps: {e} ({:?})", out.tail.last());
            Vec::new()
        }))
    }

    pub async fn show_units(&self, units: &[String]) -> HashMap<String, UnitInfo> {
        if units.is_empty() {
            return HashMap::new();
        }
        let mut args = vec!["show", "-p", "Id,ActiveState,SubState,ControlGroup"];
        args.extend(units.iter().map(String::as_str));
        match self.systemctl(&args).await {
            Ok(out) => parse_show(&out.stdout),
            Err(_) => HashMap::new(),
        }
    }
}

/// Appends a line of the agent's own narration to a command log.
pub fn append_log(path: &Path, line: &str) {
    use std::io::Write as _;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(f, "{line}");
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct PsEntry {
    pub id: String,
    pub names: Vec<String>,
    pub state: String,
    pub status: String,
    pub exit_code: i32,
    #[serde(deserialize_with = "null_as_default")]
    pub labels: BTreeMap<String, String>,
}

impl PsEntry {
    pub fn name(&self) -> &str {
        self.names.first().map(String::as_str).unwrap_or("")
    }
}

fn null_as_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

pub fn parse_ps(json: &str) -> Result<Vec<PsEntry>, serde_json::Error> {
    let trimmed = json.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(Vec::new());
    }
    serde_json::from_str(trimmed)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UnitInfo {
    pub id: String,
    pub active_state: String,
    pub sub_state: String,
    pub control_group: String,
}

/// Parses `systemctl show -p ...` for several units: blocks separated by blank lines.
pub fn parse_show(text: &str) -> HashMap<String, UnitInfo> {
    let mut out = HashMap::new();
    for block in text.split("\n\n") {
        let mut unit = UnitInfo::default();
        for line in block.lines() {
            if let Some((k, v)) = line.split_once('=') {
                match k {
                    "Id" => unit.id = v.to_string(),
                    "ActiveState" => unit.active_state = v.to_string(),
                    "SubState" => unit.sub_state = v.to_string(),
                    "ControlGroup" => unit.control_group = v.to_string(),
                    _ => {}
                }
            }
        }
        if !unit.id.is_empty() {
            out.insert(unit.id.clone(), unit);
        }
    }
    out
}

/// `oom_kill` counter from a cgroup v2 `memory.events` file (includes descendants).
pub fn parse_oom_kills(memory_events: &str) -> Option<u64> {
    memory_events
        .lines()
        .find_map(|l| l.strip_prefix("oom_kill "))
        .and_then(|v| v.trim().parse().ok())
}

pub fn read_oom_kills(control_group: &str) -> Option<u64> {
    if control_group.is_empty() {
        return None;
    }
    let path = format!("/sys/fs/cgroup{control_group}/memory.events");
    parse_oom_kills(&std::fs::read_to_string(path).ok()?)
}

fn health_from_status(status: &str) -> ContainerHealth {
    let status = status.to_ascii_lowercase();
    if status.contains("(healthy)") {
        ContainerHealth::Healthy
    } else if status.contains("(unhealthy)") {
        ContainerHealth::Unhealthy
    } else if status.contains("(starting)") || status.contains("health: starting") {
        ContainerHealth::Starting
    } else {
        ContainerHealth::None
    }
}

pub fn container_state(
    name: &str,
    ps: Option<&PsEntry>,
    unit: Option<&UnitInfo>,
) -> ContainerState {
    let unit_state = unit.map(|u| u.active_state.as_str()).unwrap_or("");
    let (state, health) = match ps.map(|p| p.state.as_str()) {
        Some("running") | Some("paused") => (
            ContainerRunState::Running,
            health_from_status(ps.map(|p| p.status.as_str()).unwrap_or("")),
        ),
        _ if unit_state == "failed" => (ContainerRunState::Failed, ContainerHealth::None),
        _ if matches!(unit_state, "activating" | "reloading") => {
            (ContainerRunState::Starting, ContainerHealth::None)
        }
        Some("created") | Some("configured") | Some("initialized") => {
            (ContainerRunState::Starting, ContainerHealth::None)
        }
        Some("exited") | Some("stopped") | Some("stopping") => {
            if ps.is_some_and(|p| p.exit_code != 0) {
                (ContainerRunState::Failed, ContainerHealth::None)
            } else {
                (ContainerRunState::Exited, ContainerHealth::None)
            }
        }
        Some(_) => (ContainerRunState::Failed, ContainerHealth::None),
        None => (ContainerRunState::Missing, ContainerHealth::None),
    };
    ContainerState {
        name: name.to_string(),
        state,
        health,
    }
}

/// Group state from the containers' podman and systemd state. Containers excluded from
/// health are reported but do not change the group state.
pub fn group_state(
    manifest: &Manifest,
    ps: &[PsEntry],
    units: &HashMap<String, UnitInfo>,
) -> GroupState {
    let by_name: HashMap<&str, &PsEntry> = ps.iter().map(|p| (p.name(), p)).collect();
    let containers: Vec<ContainerState> = manifest
        .containers
        .iter()
        .map(|c| {
            let full = container_name(&manifest.id, &c.name);
            container_state(
                &c.name,
                by_name.get(full.as_str()).copied(),
                units.get(&c.service),
            )
        })
        .collect();
    let mut counted: Vec<&ContainerState> = containers
        .iter()
        .zip(&manifest.containers)
        .filter(|(_, m)| !m.exclude_from_health)
        .map(|(s, _)| s)
        .collect();
    if counted.is_empty() {
        counted = containers.iter().collect();
    }
    let ready = |s: &&ContainerState| {
        s.state == ContainerRunState::Running
            && matches!(s.health, ContainerHealth::Healthy | ContainerHealth::None)
    };
    let running = counted
        .iter()
        .filter(|s| s.state == ContainerRunState::Running)
        .count();
    let state = if counted.iter().all(ready) {
        GroupRunState::Running
    } else if running == 0
        && !counted
            .iter()
            .any(|s| s.state == ContainerRunState::Starting)
    {
        if counted.iter().any(|s| s.state == ContainerRunState::Failed) {
            GroupRunState::Failed
        } else if manifest.stopped {
            GroupRunState::Stopped
        } else if counted
            .iter()
            .all(|s| s.state == ContainerRunState::Missing)
        {
            // Units are not running and nobody stopped them.
            GroupRunState::Failed
        } else {
            GroupRunState::Stopped
        }
    } else {
        GroupRunState::Degraded
    };
    GroupState {
        id: manifest.id.clone(),
        revision: manifest.revision.clone(),
        state,
        containers,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImageEntry {
    pub id: String,
    #[serde(deserialize_with = "null_as_default")]
    pub names: Vec<String>,
    pub created: i64,
}

pub fn parse_images(json: &str) -> Result<Vec<ImageEntry>, serde_json::Error> {
    let trimmed = json.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(Vec::new());
    }
    serde_json::from_str(trimmed)
}

/// Local build tags to delete: all but the newest `keep` per `localhost/clify/<group>`.
pub fn stale_build_tags(images: &[ImageEntry], prefix: &str, keep: usize) -> Vec<String> {
    let mut by_repo: BTreeMap<&str, Vec<(i64, &str)>> = BTreeMap::new();
    for image in images {
        for name in &image.names {
            if let Some(rest) = name.strip_prefix(prefix)
                && let Some((repo, _tag)) = rest.split_once(':')
            {
                by_repo
                    .entry(&name[..prefix.len() + repo.len()])
                    .or_default()
                    .push((image.created, name.as_str()));
            }
        }
    }
    let mut stale = Vec::new();
    for (_, mut tags) in by_repo {
        tags.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(b.1)));
        stale.extend(tags.into_iter().skip(keep).map(|(_, t)| t.to_string()));
    }
    stale
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::ManifestContainer;

    const PS: &str = r#"[
  {"AutoRemove":true,"Command":["node","server.js"],"Created":1700000000,"Exited":false,"ExitCode":0,
   "Id":"aaa","Image":"localhost/clify/api-production:3f2c1a9","Labels":{"clify.group":"api-production","clify.container":"app"},
   "Names":["api-production-app"],"State":"running","Status":"Up 5 minutes (healthy)"},
  {"Id":"bbb","Names":["api-production-worker"],"State":"exited","Status":"Exited (1) 2 seconds ago","ExitCode":1,"Labels":null},
  {"Id":"ccc","Names":["api-production-cron"],"State":"running","Status":"Up 1 minute (starting)","ExitCode":0}
]"#;

    fn manifest(names: &[(&str, bool)]) -> Manifest {
        Manifest {
            id: "api-production".into(),
            revision: "rev_01".into(),
            env_network: "env".into(),
            stopped: false,
            containers: names
                .iter()
                .map(|(n, excluded)| ManifestContainer {
                    name: n.to_string(),
                    service: format!("api-production-{n}.service"),
                    memory_max_mb: 512,
                    exclude_from_health: *excluded,
                })
                .collect(),
            secrets: vec![],
        }
    }

    #[test]
    fn parses_ps_json() {
        let entries = parse_ps(PS).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name(), "api-production-app");
        assert_eq!(entries[0].labels["clify.container"], "app");
        assert!(entries[1].labels.is_empty());
        assert!(parse_ps("null").unwrap().is_empty());
        assert!(parse_ps("").unwrap().is_empty());
    }

    #[test]
    fn derives_group_state() {
        let ps = parse_ps(PS).unwrap();
        let none = HashMap::new();

        let s = group_state(&manifest(&[("app", false)]), &ps, &none);
        assert_eq!(s.state, GroupRunState::Running);
        assert_eq!(s.containers[0].health, ContainerHealth::Healthy);
        assert_eq!(s.revision, "rev_01");

        let s = group_state(&manifest(&[("app", false), ("worker", false)]), &ps, &none);
        assert_eq!(s.state, GroupRunState::Degraded);
        assert_eq!(s.containers[1].state, ContainerRunState::Failed);

        // Excluded containers do not count.
        let s = group_state(&manifest(&[("app", false), ("worker", true)]), &ps, &none);
        assert_eq!(s.state, GroupRunState::Running);

        let s = group_state(&manifest(&[("cron", false)]), &ps, &none);
        assert_eq!(s.state, GroupRunState::Degraded);
        assert_eq!(s.containers[0].health, ContainerHealth::Starting);

        let s = group_state(&manifest(&[("worker", false)]), &ps, &none);
        assert_eq!(s.state, GroupRunState::Failed);

        let mut m = manifest(&[("gone", false)]);
        assert_eq!(group_state(&m, &ps, &none).state, GroupRunState::Failed);
        assert_eq!(
            group_state(&m, &ps, &none).containers[0].state,
            ContainerRunState::Missing
        );
        m.stopped = true;
        assert_eq!(group_state(&m, &ps, &none).state, GroupRunState::Stopped);

        let units = parse_show(
            "Id=api-production-gone.service\nActiveState=activating\nSubState=start\nControlGroup=\n",
        );
        m.stopped = false;
        let s = group_state(&m, &ps, &units);
        assert_eq!(s.containers[0].state, ContainerRunState::Starting);
        assert_eq!(s.state, GroupRunState::Degraded);
    }

    #[test]
    fn parses_systemctl_show_and_memory_events() {
        let units = parse_show(
            "Id=a.service\nActiveState=active\nSubState=running\nControlGroup=/user.slice/a.service\n\nId=b.service\nActiveState=failed\nSubState=failed\nControlGroup=\n",
        );
        assert_eq!(units["a.service"].control_group, "/user.slice/a.service");
        assert_eq!(units["b.service"].active_state, "failed");
        assert_eq!(
            parse_oom_kills("low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n"),
            Some(2)
        );
        assert_eq!(parse_oom_kills("low 0\n"), None);
    }

    #[test]
    fn picks_stale_build_tags() {
        let images = parse_images(
            r#"[
 {"Id":"1","Names":["localhost/clify/api:a"],"Created":100},
 {"Id":"2","Names":["localhost/clify/api:b"],"Created":300},
 {"Id":"3","Names":["localhost/clify/api:c","localhost/clify/api:c2"],"Created":200},
 {"Id":"4","Names":["localhost/clify/web:x"],"Created":50},
 {"Id":"5","Names":["docker.io/library/postgres:17"],"Created":10},
 {"Id":"6","Names":null,"Created":5}
]"#,
        )
        .unwrap();
        let stale = stale_build_tags(&images, "localhost/clify/", 2);
        assert_eq!(
            stale,
            vec!["localhost/clify/api:c2", "localhost/clify/api:a"]
        );
    }
}
