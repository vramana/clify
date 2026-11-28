//! Remove a group: units, containers, secrets, config files, its network, the environment
//! network when no other group uses it, and volumes when asked.

use super::common::{
    container_services, group_unit_files, log_tail, remove_unit_files, unit_values,
};
use super::{Ctx, Outcome};
use crate::manifest;
use crate::podman::Exec;
use crate::policy::check_name;
use crate::protocol::{RemoveCommand, ResultData};

pub async fn run(command: &RemoveCommand, ctx: &Ctx) -> Outcome {
    let id = &command.group_id;
    if let Err(v) = check_name("group", id) {
        return Outcome::policy_denied(v.0);
    }
    let log = ctx.log_file();
    let ex = Exec::from_ctx(ctx, &log);
    let quadlet_dir = &ctx.paths.quadlet_dir;
    let files = group_unit_files(quadlet_dir, id);
    let previous = manifest::load(&ctx.paths, id);

    let services = container_services(&files);
    if !services.is_empty() {
        let mut args = vec!["stop"];
        args.extend(services.iter().map(String::as_str));
        if let Err(e) = ex.systemctl(&args).await {
            return Outcome::from(e);
        }
    }
    let values = |key: &str| -> Vec<String> {
        files
            .values()
            .flat_map(|c| unit_values(c, key))
            .map(str::to_string)
            .collect()
    };
    let containers = values("ContainerName");
    let volumes = values("VolumeName");
    let mut networks = values("NetworkName");

    // The shared environment network goes when this was its last group.
    let env_network = previous
        .as_ref()
        .map(|m| m.env_network.clone())
        .filter(|env| {
            !env.is_empty()
                && !manifest::all(&ctx.paths)
                    .iter()
                    .any(|m| m.id != *id && m.env_network == *env)
        });
    remove_unit_files(quadlet_dir, files.keys());
    if let Some(env) = env_network {
        remove_unit_files(quadlet_dir, [format!("{env}.network")]);
        networks.push(env);
    }
    if let Err(e) = ex.daemon_reload().await {
        return Outcome::from(e);
    }

    if !containers.is_empty() {
        let mut args = vec!["rm", "--force", "--ignore"];
        args.extend(containers.iter().map(String::as_str));
        let _ = ex.podman(&args).await;
    }
    for secret in previous.iter().flat_map(|m| &m.secrets) {
        let _ = ex.podman(&["secret", "rm", secret]).await;
    }
    for network in &networks {
        let _ = ex.podman(&["network", "rm", network]).await;
    }
    if command.delete_volumes && !volumes.is_empty() {
        let mut args = vec!["volume", "rm", "--force"];
        args.extend(volumes.iter().map(String::as_str));
        if let Err(e) = ex.podman(&args).await {
            return Outcome::from(e);
        }
    }
    let _ = std::fs::remove_dir_all(ctx.paths.data_dir.join("files").join(id));
    manifest::delete(&ctx.paths, id);
    Outcome::ok(ResultData::None {}, log_tail(ctx))
}
