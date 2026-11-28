use super::{Ctx, Outcome};
use crate::protocol::LogsCommand;

pub async fn run(_command: &LogsCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("logs")
}
