use super::common::file_tail;
use super::{Ctx, Outcome};
use crate::protocol::{CommandLogCommand, ErrorCode, ResultData};

/// Anything that could leave the log directory is refused.
pub fn valid_command_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

pub async fn run(command: &CommandLogCommand, ctx: &Ctx) -> Outcome {
    if !valid_command_id(&command.command_id) {
        return Outcome::fail(ErrorCode::Invalid, "invalid command id", Vec::new());
    }
    let path = ctx
        .paths
        .log_dir
        .join(format!("{}.log", command.command_id));
    if !path.exists() {
        return Outcome::fail(
            ErrorCode::Invalid,
            format!("no log for command {}", command.command_id),
            Vec::new(),
        );
    }
    let lines = file_tail(&path, command.tail as usize);
    Outcome::ok(ResultData::Logs { lines }, Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths() {
        assert!(valid_command_id("cmd_01"));
        assert!(valid_command_id("01J9-abc.1"));
        assert!(!valid_command_id("../etc/passwd"));
        assert!(!valid_command_id("a/b"));
        assert!(!valid_command_id("a\\b"));
        assert!(!valid_command_id(".."));
        assert!(!valid_command_id(""));
    }
}
