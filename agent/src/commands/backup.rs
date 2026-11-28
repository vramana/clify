//! `backup`: dump a database inside its container, encrypt the stream to the team's age
//! recipient while writing it to a scratch file (plaintext never touches disk), then upload
//! it with the upload-only S3 key.

use std::io::BufWriter;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use tokio::process::Command;

use super::{Ctx, Outcome, container_name};
use crate::process::{self, RunOptions};
use crate::protocol::{BackupCommand, DatabaseEngine, ErrorCode, ResultData};

pub(super) mod crypt;
pub(super) mod pipe;
// Lives at `src/s3.rs`; move to `mod s3;` in main.rs once the core declares it.
#[path = "../s3.rs"]
pub(super) mod s3;

pub async fn run(command: &BackupCommand, ctx: &Ctx) -> Outcome {
    if !safe_id(&ctx.id) {
        return Outcome::fail(ErrorCode::Invalid, "invalid command id", Vec::new());
    }
    let recipient = match crypt::parse_recipient(&command.age_public_key) {
        Ok(r) => r,
        Err(e) => return Outcome::fail(ErrorCode::Invalid, e, Vec::new()),
    };
    let name = container_name(&command.group_id, &command.container);
    if let Err(outcome) = require_running(ctx, &name, &command.group_id).await {
        return outcome;
    }

    let scratch = match scratch_file(ctx, "backup.age").await {
        Ok(p) => p,
        Err(outcome) => return outcome,
    };
    let outcome = dump_and_upload(command, ctx, &name, recipient, &scratch).await;
    let _ = tokio::fs::remove_file(&scratch).await;
    outcome
}

async fn dump_and_upload(
    command: &BackupCommand,
    ctx: &Ctx,
    name: &str,
    recipient: age::x25519::Recipient,
    scratch: &Path,
) -> Outcome {
    ctx.progress.phase("dumping");
    let file = match std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(scratch)
    {
        Ok(f) => f,
        Err(e) => return failed(format!("cannot create {}: {e}", scratch.display())),
    };
    let mut exec = Command::new("podman");
    exec.args(dump_argv(
        name,
        command.engine,
        command.user.as_deref(),
        command.database.as_deref(),
    ));
    let log = ctx.log_file();
    let encrypted = pipe::stdout_to(exec, limits(ctx, &log), move |plaintext| {
        let (file, sha, size) = crypt::encrypt(&recipient, plaintext, BufWriter::new(file))?;
        file.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        Ok((sha, size))
    })
    .await;
    let (sha256, size_bytes) = match encrypted {
        Ok(v) => v,
        Err(e) => return pipe_failed(e),
    };

    ctx.progress.phase("uploading");
    let upload = s3::put_object(
        &command.destination,
        &command.object_key,
        scratch,
        &sha256,
        size_bytes,
    );
    if let Err(outcome) = super::build::bounded(ctx, ctx.deadline, upload).await {
        return outcome;
    }
    Outcome::ok(
        ResultData::Backup {
            object_key: command.object_key.clone(),
            size_bytes,
            sha256,
        },
        Vec::new(),
    )
}

/// `podman exec` arguments that write the dump to stdout. User and database are passed as
/// positional parameters, never spliced into the script. Passwords come from the container's
/// own environment.
pub fn dump_argv(
    container: &str,
    engine: DatabaseEngine,
    user: Option<&str>,
    database: Option<&str>,
) -> Vec<String> {
    let script = match engine {
        DatabaseEngine::Postgresql => concat!(
            r#"u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-$u}}"; "#,
            r#"PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -U "$u" -d "$d" -Fc"#
        ),
        DatabaseEngine::Redis => concat!(
            r#"set -e; [ -z "$REDIS_PASSWORD" ] || export REDISCLI_AUTH="$REDIS_PASSWORD"; "#,
            r#"f=$(mktemp); trap 'rm -f "$f"' EXIT; "#,
            r#"redis-cli --no-auth-warning --rdb "$f" >&2; cat "$f""#
        ),
    };
    [
        "exec",
        container,
        "sh",
        "-c",
        script,
        "sh",
        user.unwrap_or(""),
        database.unwrap_or(""),
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Command ids become file names.
pub(super) fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

pub(super) fn limits<'a>(ctx: &'a Ctx, log: &'a Path) -> pipe::Limits<'a> {
    pipe::Limits {
        deadline: ctx.deadline,
        cancel: &ctx.cancel,
        log_file: log,
    }
}

pub(super) fn failed(message: impl Into<String>) -> Outcome {
    Outcome::fail(ErrorCode::Failed, message, Vec::new())
}

pub(super) fn pipe_failed(error: pipe::PipeError) -> Outcome {
    let tail = error.tail();
    let code = match error {
        pipe::PipeError::Timeout { .. } => ErrorCode::Timeout,
        pipe::PipeError::Cancelled { .. } => ErrorCode::Cancelled,
        _ => ErrorCode::Failed,
    };
    Outcome::fail(code, error.to_string(), tail)
}

pub(super) async fn scratch_file(ctx: &Ctx, suffix: &str) -> Result<PathBuf, Outcome> {
    tokio::fs::create_dir_all(&ctx.paths.work_dir)
        .await
        .map_err(|e| failed(format!("cannot create work dir: {e}")))?;
    Ok(ctx.paths.work_dir.join(format!("{}.{suffix}", ctx.id)))
}

/// Fails with a clear message unless the container exists and is running.
pub(super) async fn require_running(ctx: &Ctx, name: &str, group_id: &str) -> Result<(), Outcome> {
    let mut inspect = Command::new("podman");
    inspect.args([
        "container",
        "inspect",
        "--format",
        "{{.State.Running}}",
        name,
    ]);
    let log = ctx.log_file();
    let result = process::run(
        inspect,
        RunOptions {
            deadline: ctx.deadline,
            cancel: &ctx.cancel,
            log_file: Some(&log),
            stdin: None,
            capture_stdout: true,
        },
    )
    .await;
    match result {
        Ok(out) if out.stdout.trim() == "true" => Ok(()),
        Ok(_) => Err(failed(format!(
            "container {name} of group {group_id} is not running"
        ))),
        Err(crate::process::ProcessError::Exit { .. }) => Err(failed(format!(
            "container {name} of group {group_id} does not exist on this server"
        ))),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgres_dump_arguments() {
        let argv = dump_argv(
            "db-production-db",
            DatabaseEngine::Postgresql,
            Some("app"),
            Some("app; rm -rf /"),
        );
        assert_eq!(argv[..4], ["exec", "db-production-db", "sh", "-c"]);
        assert!(argv[4].contains("pg_dump -U \"$u\" -d \"$d\" -Fc"));
        assert_eq!(argv[5..], ["sh", "app", "app; rm -rf /"]);
    }

    #[test]
    fn redis_dump_keeps_stdout_clean() {
        let argv = dump_argv("cache-redis", DatabaseEngine::Redis, None, None);
        assert!(argv[4].contains("--rdb \"$f\" >&2"));
        assert_eq!(argv[6..], ["", ""]);
    }

    #[test]
    fn scripts_parse() {
        for engine in [DatabaseEngine::Postgresql, DatabaseEngine::Redis] {
            let argv = dump_argv("c", engine, None, None);
            let status = std::process::Command::new("sh")
                .args(["-n", "-c", &argv[4]])
                .status()
                .unwrap();
            assert!(status.success());
        }
    }

    #[test]
    fn command_ids() {
        assert!(safe_id("cmd_01-abc"));
        assert!(!safe_id("../x"));
        assert!(!safe_id(""));
    }
}
