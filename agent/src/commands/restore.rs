use super::{Ctx, Outcome};
use crate::protocol::RestoreCommand;

pub async fn run(_command: &RestoreCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("restore")
}
