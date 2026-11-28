//! Deploy a group: write config and secrets, render Quadlet units, restart what changed,
//! wait until healthy, and roll back to the previous units on failure.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::common::{self, container_services, current_state, detached, fail, group_unit_files};
use super::{Ctx, Outcome};
use crate::fsutil::{write_atomic, write_if_changed};
use crate::manifest::{self, Manifest};
use crate::podman::{Exec, UnitInfo, append_log};
use crate::protocol::{
    ContainerHealth, ContainerRunState, DeployCommand, ErrorCode, GroupState, ResultData,
};
use crate::quadlet::{self, GROUP_LABEL, GroupPlan};

const POLL: Duration = Duration::from_secs(2);

pub async fn run(command: &DeployCommand, ctx: &Ctx) -> Outcome {
    let group = &command.group;
    if let Err(v) = ctx.policy.check_group(group) {
        return Outcome::policy_denied(v.0);
    }
    let files_root = ctx.paths.data_dir.join("files");
    let plan = match quadlet::plan_group(group, &files_root) {
        Ok(plan) => plan,
        Err(message) => return Outcome::fail(ErrorCode::Invalid, message, Vec::new()),
    };
    let log = ctx.log_file();
    let ex = Exec::from_ctx(ctx, &log);
    let previous = manifest::load(&ctx.paths, &group.id);
    append_log(
        &log,
        &format!("deploying {} revision {}", group.id, group.revision),
    );

    ctx.progress.phase("writing config");
    if let Err(e) = write_config(&plan) {
        return fail(ctx, ErrorCode::Failed, format!("writing config: {e}"));
    }
    let existing: HashSet<&str> = previous
        .iter()
        .flat_map(|m| m.secrets.iter().map(String::as_str))
        .collect();
    for secret in plan.containers.iter().flat_map(|c| &c.secrets) {
        if existing.contains(secret.name.as_str()) {
            continue;
        }
        if let Err(e) = ex.secret_create(&secret.name, &secret.value).await {
            return with_log(ctx, e.into());
        }
    }

    ctx.progress.phase("writing units");
    let quadlet_dir = &ctx.paths.quadlet_dir;
    let old_files = group_unit_files(quadlet_dir, &group.id);
    // Previous content of every file this deploy touches (`None`: did not exist).
    let mut backup: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut changed = Vec::new();
    for unit in &plan.units {
        let old = std::fs::read_to_string(quadlet_dir.join(&unit.name)).ok();
        if old.as_deref() != Some(unit.content.as_str()) {
            backup.insert(unit.name.clone(), old);
            changed.push(unit.name.clone());
        }
    }
    let new_names: HashSet<&str> = plan.units.iter().map(|u| u.name.as_str()).collect();
    let removed: BTreeMap<String, String> = old_files
        .iter()
        .filter(|(n, _)| !new_names.contains(n.as_str()))
        .map(|(n, c)| (n.clone(), c.clone()))
        .collect();
    for (name, content) in &removed {
        backup.insert(name.clone(), Some(content.clone()));
    }
    let old_services: HashSet<String> = container_services(&old_files).into_iter().collect();

    let before_ids = container_ids(&ex, &group.id).await;
    let removed_services = container_services(&removed);
    if !removed_services.is_empty() {
        let mut args = vec!["stop"];
        args.extend(removed_services.iter().map(String::as_str));
        if let Err(e) = ex.systemctl(&args).await {
            return with_log(ctx, e.into());
        }
    }
    let applied = apply_units(ctx, &plan, &changed, &removed);
    if let Err(e) = applied {
        restore(ctx, &backup);
        return fail(ctx, ErrorCode::Failed, format!("writing units: {e}"));
    }

    let restarted: Vec<String> = plan
        .containers
        .iter()
        .filter(|c| changed.contains(&format!("{}.container", c.container_name)))
        .map(|c| c.service.clone())
        .collect();
    let all_services: Vec<String> = plan.containers.iter().map(|c| c.service.clone()).collect();
    ctx.progress.phase("starting");
    let started = start(&ex, &restarted, &all_services).await;

    let manifest = Manifest::from_plan(&group.id, &group.revision, &group.env_network, &plan);
    let waited = match started {
        Ok(()) => {
            ctx.progress.phase("waiting for health");
            wait_ready(&ex, &manifest, &restarted, &before_ids).await
        }
        Err(e) => Err(Failure::from_process(e)),
    };

    match waited {
        Ok(state) => {
            finish(ctx, &plan, &manifest, previous.as_ref()).await;
            append_log(&log, "deploy succeeded");
            Outcome::ok(ResultData::Health { group: state }, common::log_tail(ctx))
        }
        Err(failure) => {
            ctx.progress.phase("rolling back");
            let token = CancellationToken::new();
            let rb = detached(&token, &log, Duration::from_secs(120));
            diagnose(&rb, &manifest).await;
            let new_services: Vec<String> = all_services
                .iter()
                .filter(|s| !old_services.contains(*s))
                .cloned()
                .collect();
            rollback(ctx, &rb, &backup, &new_services, &restarted, &old_services).await;
            for secret in manifest
                .secrets
                .iter()
                .filter(|s| !existing.contains(s.as_str()))
            {
                let _ = rb.podman(&["secret", "rm", secret]).await;
            }
            let target = previous
                .as_ref()
                .map(|p| format!("rolled back to revision {}", p.revision))
                .unwrap_or_else(|| "removed the new units".into());
            fail(
                ctx,
                failure.code,
                format!("deploy failed: {}; {target}", failure.message),
            )
        }
    }
}

fn with_log(ctx: &Ctx, outcome: Outcome) -> Outcome {
    let mut outcome = outcome;
    if outcome.tail.is_empty() {
        outcome.tail = common::log_tail(ctx);
    }
    outcome
}

struct Failure {
    code: ErrorCode,
    message: String,
}

impl Failure {
    fn from_process(e: crate::process::ProcessError) -> Self {
        let outcome = Outcome::from(e);
        let error = outcome.error.expect("failure has an error");
        Self {
            code: error.code,
            message: error.message,
        }
    }
}

fn write_config(plan: &GroupPlan) -> std::io::Result<()> {
    for c in &plan.containers {
        if let Some(env) = &c.env_file {
            write_if_changed(&env.path, &env.content, env.mode)?;
        }
        for file in &c.files {
            // Mounted into another user namespace: the container sees "other" permissions.
            write_if_changed(
                &file.source.path,
                &file.source.content,
                file.source.mode | 0o444,
            )?;
        }
        for dir in &c.dirs {
            std::fs::create_dir_all(&dir.source)?;
        }
    }
    Ok(())
}

fn apply_units(
    ctx: &Ctx,
    plan: &GroupPlan,
    changed: &[String],
    removed: &BTreeMap<String, String>,
) -> std::io::Result<()> {
    let dir = &ctx.paths.quadlet_dir;
    common::remove_unit_files(dir, removed.keys());
    for unit in plan.units.iter().filter(|u| changed.contains(&u.name)) {
        write_atomic(&dir.join(&unit.name), unit.content.as_bytes(), 0o644)?;
    }
    Ok(())
}

fn restore(ctx: &Ctx, backup: &BTreeMap<String, Option<String>>) {
    let dir = &ctx.paths.quadlet_dir;
    for (name, content) in backup {
        let path = dir.join(name);
        match content {
            Some(c) => {
                let _ = write_atomic(&path, c.as_bytes(), 0o644);
            }
            None => {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// Reloads systemd, restarts units whose file changed and starts everything else. systemd
/// orders the jobs by the units' `After=`.
async fn start(
    ex: &Exec<'_>,
    restart: &[String],
    all: &[String],
) -> Result<(), crate::process::ProcessError> {
    ex.daemon_reload().await?;
    if !restart.is_empty() {
        let mut args = vec!["restart", "--no-block"];
        args.extend(restart.iter().map(String::as_str));
        ex.systemctl(&args).await?;
    }
    let mut args = vec!["start", "--no-block"];
    args.extend(all.iter().map(String::as_str));
    ex.systemctl(&args).await?;
    Ok(())
}

async fn container_ids(ex: &Exec<'_>, group_id: &str) -> HashMap<String, String> {
    ex.ps(&format!("{GROUP_LABEL}={group_id}"))
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.name().to_string(), p.id))
        .collect()
}

/// Whether the group is up: every counted container runs the new unit and is healthy.
pub fn ready(
    manifest: &Manifest,
    state: &GroupState,
    units: &HashMap<String, UnitInfo>,
    ids: &HashMap<String, String>,
    restarted: &[String],
    before_ids: &HashMap<String, String>,
) -> Result<bool, String> {
    let mut all_ready = true;
    for (m, s) in manifest.containers.iter().zip(&state.containers) {
        let unit = units.get(&m.service);
        if unit.is_some_and(|u| u.active_state == "failed") {
            return Err(format!("{} failed to start", m.name));
        }
        if m.exclude_from_health {
            continue;
        }
        let name = crate::commands::container_name(&manifest.id, &m.name);
        let fresh = !restarted.contains(&m.service)
            || ids
                .get(&name)
                .is_some_and(|id| before_ids.get(&name) != Some(id));
        let up = s.state == ContainerRunState::Running
            && matches!(s.health, ContainerHealth::Healthy | ContainerHealth::None)
            && unit.is_some_and(|u| u.active_state == "active");
        all_ready &= up && fresh;
    }
    Ok(all_ready)
}

async fn wait_ready(
    ex: &Exec<'_>,
    manifest: &Manifest,
    restarted: &[String],
    before_ids: &HashMap<String, String>,
) -> Result<GroupState, Failure> {
    loop {
        let ps = ex
            .ps(&format!("{GROUP_LABEL}={}", manifest.id))
            .await
            .map_err(Failure::from_process)?;
        let units = ex.show_units(&manifest.services()).await;
        let state = crate::podman::group_state(manifest, &ps, &units);
        let ids: HashMap<String, String> = ps
            .into_iter()
            .map(|p| (p.name().to_string(), p.id))
            .collect();
        match ready(manifest, &state, &units, &ids, restarted, before_ids) {
            Ok(true) => return Ok(state),
            Ok(false) => {}
            Err(message) => {
                return Err(Failure {
                    code: ErrorCode::Failed,
                    message,
                });
            }
        }
        let not_ready: Vec<&str> = state
            .containers
            .iter()
            .filter(|c| {
                c.state != ContainerRunState::Running
                    || !matches!(c.health, ContainerHealth::Healthy | ContainerHealth::None)
            })
            .map(|c| c.name.as_str())
            .collect();
        tokio::select! {
            _ = tokio::time::sleep(POLL) => {}
            _ = ex.cancel.cancelled() => return Err(Failure { code: ErrorCode::Cancelled, message: "cancelled".into() }),
            _ = tokio::time::sleep_until(ex.deadline) => {
                return Err(Failure {
                    code: ErrorCode::Timeout,
                    message: format!("timed out waiting for {}", not_ready.join(", ")),
                });
            }
        }
        if Instant::now() >= ex.deadline {
            return Err(Failure {
                code: ErrorCode::Timeout,
                message: format!("timed out waiting for {}", not_ready.join(", ")),
            });
        }
    }
}

/// Appends the last output of containers that did not come up to the command log.
async fn diagnose(ex: &Exec<'_>, manifest: &Manifest) {
    let state = current_state(ex, manifest).await;
    for c in &state.containers {
        if c.state == ContainerRunState::Running && c.health != ContainerHealth::Unhealthy {
            continue;
        }
        let name = crate::commands::container_name(&manifest.id, &c.name);
        let _ = ex.podman(&["logs", "--tail", "40", &name]).await;
        let service = format!("{name}.service");
        let _ = ex
            .run(
                "journalctl",
                &[
                    "--user",
                    "-u",
                    &service,
                    "-n",
                    "40",
                    "--no-pager",
                    "-o",
                    "cat",
                ],
                None,
            )
            .await;
    }
}

async fn rollback(
    ctx: &Ctx,
    ex: &Exec<'_>,
    backup: &BTreeMap<String, Option<String>>,
    new_services: &[String],
    restarted: &[String],
    old_services: &HashSet<String>,
) {
    if !new_services.is_empty() {
        let mut args = vec!["stop"];
        args.extend(new_services.iter().map(String::as_str));
        let _ = ex.systemctl(&args).await;
    }
    restore(ctx, backup);
    let restart: Vec<String> = restarted
        .iter()
        .filter(|s| old_services.contains(*s))
        .cloned()
        .collect();
    let mut old: Vec<String> = old_services.iter().cloned().collect();
    old.sort();
    let _ = start(ex, &restart, &old).await;
}

/// After success: record the manifest and drop what only the previous revision used.
async fn finish(ctx: &Ctx, plan: &GroupPlan, manifest: &Manifest, previous: Option<&Manifest>) {
    if let Err(e) = manifest::save(&ctx.paths, manifest) {
        append_log(&ctx.log_file(), &format!("warning: saving manifest: {e}"));
    }
    let token = CancellationToken::new();
    let log = ctx.log_file();
    let cleanup = detached(&token, &log, Duration::from_secs(60));
    if let Some(previous) = previous {
        let keep: HashSet<&str> = manifest.secrets.iter().map(String::as_str).collect();
        for secret in previous
            .secrets
            .iter()
            .filter(|s| !keep.contains(s.as_str()))
        {
            let _ = cleanup.podman(&["secret", "rm", secret]).await;
        }
        let kept: HashSet<&str> = manifest
            .containers
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        for gone in previous
            .containers
            .iter()
            .filter(|c| !kept.contains(c.name.as_str()))
        {
            let dir = ctx
                .paths
                .data_dir
                .join("files")
                .join(&manifest.id)
                .join(&gone.name);
            let _ = std::fs::remove_dir_all(dir);
        }
    }
    for c in &plan.containers {
        let Ok(entries) = std::fs::read_dir(&c.base_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path != c.config_dir && entry.file_name() != "dirs" {
                let _ = std::fs::remove_dir_all(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::ManifestContainer;
    use crate::podman::{group_state, parse_ps, parse_show};

    fn manifest() -> Manifest {
        Manifest {
            id: "api".into(),
            revision: "rev_02".into(),
            env_network: "env".into(),
            stopped: false,
            containers: vec![
                ManifestContainer {
                    name: "app".into(),
                    service: "api-app.service".into(),
                    memory_max_mb: 512,
                    exclude_from_health: false,
                },
                ManifestContainer {
                    name: "migrate".into(),
                    service: "api-migrate.service".into(),
                    memory_max_mb: 256,
                    exclude_from_health: true,
                },
            ],
            secrets: vec![],
        }
    }

    fn check(ps: &str, show: &str, before: &[(&str, &str)]) -> Result<bool, String> {
        let m = manifest();
        let ps = parse_ps(ps).unwrap();
        let units = parse_show(show);
        let state = group_state(&m, &ps, &units);
        let ids = ps
            .iter()
            .map(|p| (p.name().to_string(), p.id.clone()))
            .collect();
        let before = before
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect();
        ready(
            &m,
            &state,
            &units,
            &ids,
            &["api-app.service".into()],
            &before,
        )
    }

    const ACTIVE: &str = "Id=api-app.service\nActiveState=active\nSubState=running\n\nId=api-migrate.service\nActiveState=inactive\n";
    const HEALTHY: &str =
        r#"[{"Id":"new","Names":["api-app"],"State":"running","Status":"Up 1 second (healthy)"}]"#;

    #[test]
    fn waits_for_the_new_healthy_container() {
        assert_eq!(check(HEALTHY, ACTIVE, &[]), Ok(true));
        assert_eq!(check(HEALTHY, ACTIVE, &[("api-app", "old")]), Ok(true));
        // Still the container from before the restart.
        assert_eq!(check(HEALTHY, ACTIVE, &[("api-app", "new")]), Ok(false));
        let starting = r#"[{"Id":"new","Names":["api-app"],"State":"running","Status":"Up 1 second (starting)"}]"#;
        assert_eq!(check(starting, ACTIVE, &[]), Ok(false));
        let activating = "Id=api-app.service\nActiveState=activating\n";
        assert_eq!(check(HEALTHY, activating, &[]), Ok(false));
        let failed = "Id=api-app.service\nActiveState=failed\n";
        assert!(check("[]", failed, &[]).unwrap_err().contains("app failed"));
    }
}
