//! Stop a group's containers and keep them stopped across reboots by removing their
//! container units. Networks, volumes, config and the manifest stay for the next deploy.

use std::collections::BTreeMap;

use super::common::{container_services, fail, group_unit_files, log_tail, remove_unit_files};
use super::{Ctx, Outcome};
use crate::manifest;
use crate::podman::Exec;
use crate::policy::check_name;
use crate::protocol::{ErrorCode, GroupRef, ResultData};

pub async fn run(command: &GroupRef, ctx: &Ctx) -> Outcome {
    if let Err(v) = check_name("group", &command.group_id) {
        return Outcome::policy_denied(v.0);
    }
    let log = ctx.log_file();
    let ex = Exec::from_ctx(ctx, &log);
    let containers: BTreeMap<String, String> =
        group_unit_files(&ctx.paths.quadlet_dir, &command.group_id)
            .into_iter()
            .filter(|(n, _)| n.ends_with(".container"))
            .collect();
    let services = container_services(&containers);
    if !services.is_empty() {
        let mut args = vec!["stop"];
        args.extend(services.iter().map(String::as_str));
        if let Err(e) = ex.systemctl(&args).await {
            return Outcome::from(e);
        }
        remove_unit_files(&ctx.paths.quadlet_dir, containers.keys());
        if let Err(e) = ex.daemon_reload().await {
            return Outcome::from(e);
        }
    }
    if let Some(mut m) = manifest::load(&ctx.paths, &command.group_id) {
        m.stopped = true;
        if let Err(e) = manifest::save(&ctx.paths, &m) {
            return fail(ctx, ErrorCode::Failed, format!("saving manifest: {e}"));
        }
    }
    Outcome::ok(ResultData::None {}, log_tail(ctx))
}
