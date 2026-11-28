//! Heartbeat contents and the events derived from comparing one heartbeat to the last.

use std::collections::HashMap;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::config::Paths;
use crate::manifest;
use crate::metrics::{self, CpuTimes};
use crate::podman::{Exec, group_state, read_oom_kills};
use crate::protocol::{EventKind, GroupRunState, GroupState, Metrics};
use crate::quadlet::GROUP_LABEL;

/// Free disk below this share of the data filesystem raises `disk_low`.
const DISK_LOW_RATIO: f64 = 0.10;

#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub kind: EventKind,
    pub group_id: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OomSample {
    pub group_id: String,
    pub container: String,
    pub service: String,
    pub kills: u64,
    pub memory_max_mb: u32,
}

#[derive(Debug, Default)]
pub struct MonitorState {
    groups: HashMap<String, GroupRunState>,
    oom_kills: HashMap<String, u64>,
    disk_low: bool,
    pub cpu: Option<CpuTimes>,
}

/// Events for what changed since the previous call.
pub fn detect(
    state: &mut MonitorState,
    metrics: &Metrics,
    groups: &[GroupState],
    oom: &[OomSample],
) -> Vec<Event> {
    let mut events = Vec::new();

    if metrics.disk_total_mb > 0 {
        let low = (metrics.disk_free_mb as f64) < metrics.disk_total_mb as f64 * DISK_LOW_RATIO;
        if low && !state.disk_low {
            events.push(Event {
                kind: EventKind::DiskLow,
                group_id: None,
                detail: format!(
                    "{} MiB free of {} MiB",
                    metrics.disk_free_mb, metrics.disk_total_mb
                ),
            });
        }
        state.disk_low = low;
    }

    let mut seen = HashMap::new();
    for g in groups {
        let before = state.groups.get(&g.id).copied();
        if g.state == GroupRunState::Failed && before != Some(GroupRunState::Failed) {
            let failed: Vec<&str> = g
                .containers
                .iter()
                .filter(|c| !matches!(c.state, crate::protocol::ContainerRunState::Running))
                .map(|c| c.name.as_str())
                .collect();
            events.push(Event {
                kind: EventKind::UnitFailed,
                group_id: Some(g.id.clone()),
                detail: format!("not running: {}", failed.join(", ")),
            });
        }
        seen.insert(g.id.clone(), g.state);
    }
    state.groups = seen;

    let mut counts = HashMap::new();
    for s in oom {
        // A restarted unit gets a new cgroup whose counter starts again from zero.
        let new_kills = match state.oom_kills.get(&s.service) {
            Some(&before) if s.kills >= before => s.kills - before,
            Some(_) => s.kills,
            None => 0,
        };
        if new_kills > 0 {
            events.push(Event {
                kind: EventKind::OomKill,
                group_id: Some(s.group_id.clone()),
                detail: format!(
                    "container {} was killed: memory limit {} MiB",
                    s.container, s.memory_max_mb
                ),
            });
        }
        counts.insert(s.service.clone(), s.kills);
    }
    state.oom_kills = counts;
    events
}

pub struct Report {
    pub metrics: Metrics,
    pub groups: Vec<GroupState>,
    pub events: Vec<Event>,
}

pub async fn collect(paths: &Paths, state: &tokio::sync::Mutex<MonitorState>) -> Report {
    let mut state = state.lock().await;
    let (metrics, cpu) = metrics::collect(&paths.data_dir, state.cpu).await;
    state.cpu = cpu;

    let token = CancellationToken::new();
    let ex = Exec {
        deadline: tokio::time::Instant::now() + Duration::from_secs(20),
        cancel: &token,
        log_file: None,
    };
    let manifests = manifest::all(paths);
    let ps = if manifests.is_empty() {
        Vec::new()
    } else {
        ex.ps(GROUP_LABEL).await.unwrap_or_default()
    };
    let services: Vec<String> = manifests.iter().flat_map(|m| m.services()).collect();
    let units = ex.show_units(&services).await;

    let groups: Vec<GroupState> = manifests
        .iter()
        .map(|m| group_state(m, &ps, &units))
        .collect();
    let oom: Vec<OomSample> = manifests
        .iter()
        .flat_map(|m| {
            m.containers.iter().filter_map(|c| {
                let unit = units.get(&c.service)?;
                Some(OomSample {
                    group_id: m.id.clone(),
                    container: c.name.clone(),
                    service: c.service.clone(),
                    kills: read_oom_kills(&unit.control_group)?,
                    memory_max_mb: c.memory_max_mb,
                })
            })
        })
        .collect();
    let events = detect(&mut state, &metrics, &groups, &oom);
    Report {
        metrics,
        groups,
        events,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ContainerHealth, ContainerRunState, ContainerState};

    fn metrics(free: u64) -> Metrics {
        Metrics {
            cpu_percent: 0.0,
            load1: 0.0,
            mem_total_mb: 1,
            mem_available_mb: 1,
            disk_total_mb: 1000,
            disk_free_mb: free,
        }
    }

    fn group(state: GroupRunState) -> GroupState {
        GroupState {
            id: "api".into(),
            revision: "r".into(),
            state,
            containers: vec![ContainerState {
                name: "app".into(),
                state: ContainerRunState::Failed,
                health: ContainerHealth::None,
            }],
        }
    }

    fn oom(kills: u64) -> OomSample {
        OomSample {
            group_id: "api".into(),
            container: "app".into(),
            service: "api-app.service".into(),
            kills,
            memory_max_mb: 512,
        }
    }

    #[test]
    fn disk_low_once_per_crossing() {
        let mut s = MonitorState::default();
        assert_eq!(
            detect(&mut s, &metrics(50), &[], &[])[0].kind,
            EventKind::DiskLow
        );
        assert!(detect(&mut s, &metrics(40), &[], &[]).is_empty());
        assert!(detect(&mut s, &metrics(500), &[], &[]).is_empty());
        assert_eq!(detect(&mut s, &metrics(10), &[], &[]).len(), 1);
    }

    #[test]
    fn unit_failed_on_transition() {
        let mut s = MonitorState::default();
        let m = metrics(500);
        assert!(detect(&mut s, &m, &[group(GroupRunState::Running)], &[]).is_empty());
        let events = detect(&mut s, &m, &[group(GroupRunState::Failed)], &[]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::UnitFailed);
        assert_eq!(events[0].detail, "not running: app");
        assert!(detect(&mut s, &m, &[group(GroupRunState::Failed)], &[]).is_empty());
    }

    #[test]
    fn oom_kill_on_counter_increase() {
        let mut s = MonitorState::default();
        let m = metrics(500);
        assert!(detect(&mut s, &m, &[], &[oom(3)]).is_empty());
        assert!(detect(&mut s, &m, &[], &[oom(3)]).is_empty());
        let events = detect(&mut s, &m, &[], &[oom(4)]);
        assert_eq!(events[0].kind, EventKind::OomKill);
        assert_eq!(
            events[0].detail,
            "container app was killed: memory limit 512 MiB"
        );
        // Counter reset by a restart, with a kill in the new cgroup.
        assert_eq!(detect(&mut s, &m, &[], &[oom(1)]).len(), 1);
        assert!(detect(&mut s, &m, &[], &[oom(0)]).is_empty());
    }
}
