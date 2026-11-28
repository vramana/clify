use super::{Ctx, Outcome};
use crate::protocol::GroupRef;

pub async fn run(_command: &GroupRef, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("health")
}
