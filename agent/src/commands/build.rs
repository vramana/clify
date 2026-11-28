use super::{Ctx, Outcome};
use crate::protocol::BuildCommand;

pub async fn run(_command: &BuildCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("build")
}
