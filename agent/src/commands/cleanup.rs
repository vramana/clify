use super::{Ctx, Outcome};
use crate::protocol::CleanupCommand;

pub async fn run(_command: &CleanupCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("cleanup")
}
