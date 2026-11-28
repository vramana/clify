use super::{Ctx, Outcome};
use crate::protocol::BackupCommand;

pub async fn run(_command: &BackupCommand, _ctx: &Ctx) -> Outcome {
    Outcome::not_implemented("backup")
}
