use super::{Ctx, Outcome};
use crate::protocol::DeployCommand;

pub async fn run(_command: &DeployCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("deploy")
}
