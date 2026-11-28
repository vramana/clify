use super::{Ctx, Outcome};
use crate::protocol::CommandLogCommand;

pub async fn run(_command: &CommandLogCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("commandLog")
}
