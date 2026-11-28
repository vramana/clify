use super::{Ctx, Outcome};
use crate::protocol::TunnelCommand;

pub async fn run(_command: &TunnelCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("tunnel")
}
