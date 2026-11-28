use super::common::{current_state, manifest_or_units};
use super::{Ctx, Outcome};
use crate::podman::Exec;
use crate::policy::check_name;
use crate::protocol::{ErrorCode, GroupRef, ResultData};

pub async fn run(command: &GroupRef, ctx: &Ctx) -> Outcome {
    if let Err(v) = check_name("group", &command.group_id) {
        return Outcome::policy_denied(v.0);
    }
    let Some(manifest) = manifest_or_units(ctx, &command.group_id) else {
        return Outcome::fail(
            ErrorCode::Invalid,
            format!("group {} is not deployed on this server", command.group_id),
            Vec::new(),
        );
    };
    let ex = Exec {
        deadline: ctx.deadline,
        cancel: &ctx.cancel,
        log_file: None,
    };
    let group = current_state(&ex, &manifest).await;
    Outcome::ok(ResultData::Health { group }, Vec::new())
}
