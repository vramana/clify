use super::{Ctx, Outcome};
use crate::protocol::RemoveCommand;

pub async fn run(_command: &RemoveCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("remove")
}
