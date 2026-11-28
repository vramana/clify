//! `restore`: download an encrypted dump with the read credentials supplied for this restore,
//! check it decrypts completely, then stream the plaintext into the database container.
//! The age identity stays in memory.

use std::fs::File;
use std::io::{self, BufReader};
use std::path::Path;

use tokio::process::Command;

use super::backup::{crypt, limits, pipe, pipe_failed, require_running, scratch_file};
use super::{Ctx, Outcome, container_name};
use crate::process::{self, RunOptions};
use crate::protocol::{DatabaseEngine, ErrorCode, RestoreCommand, ResultData};
use crate::s3;

pub async fn run(command: &RestoreCommand, ctx: &Ctx) -> Outcome {
    if !super::backup::safe_id(&ctx.id) {
        return Outcome::fail(ErrorCode::Invalid, "invalid command id", Vec::new());
    }
    let identity = match crypt::parse_identity(&command.age_identity) {
        Ok(i) => i,
        Err(e) => return Outcome::fail(ErrorCode::Invalid, e, Vec::new()),
    };
    let name = container_name(&command.group_id, &command.container);
    if let Err(outcome) = require_running(ctx, &name, &command.group_id).await {
        return outcome;
    }
    let scratch = match scratch_file(ctx, "restore.age").await {
        Ok(p) => p,
        Err(outcome) => return outcome,
    };
    let outcome = download_and_restore(command, ctx, &name, identity, &scratch).await;
    let _ = tokio::fs::remove_file(&scratch).await;
    outcome
}

async fn download_and_restore(
    command: &RestoreCommand,
    ctx: &Ctx,
    name: &str,
    identity: age::x25519::Identity,
    scratch: &Path,
) -> Outcome {
    ctx.progress.phase("downloading");
    let download = s3::get_object(&command.source, &command.object_key, scratch);
    if let Err(outcome) = super::build::bounded(ctx, ctx.deadline, download).await {
        return outcome;
    }

    // A truncated or tampered file must fail before `pg_restore --clean` drops anything.
    ctx.progress.phase("verifying");
    let identity = std::sync::Arc::new(identity);
    let (id, path) = (identity.clone(), scratch.to_path_buf());
    let check = async move {
        tokio::task::spawn_blocking(move || {
            let file = BufReader::new(File::open(&path)?);
            crypt::decrypt(&id, file, &mut io::sink())
        })
        .await?
        .map_err(|e| anyhow::anyhow!("cannot decrypt the backup: {e}"))
    };
    if let Err(outcome) = super::build::bounded(ctx, ctx.deadline, check).await {
        return outcome;
    }

    ctx.progress.phase("restoring");
    let log = ctx.log_file();
    let mut exec = Command::new("podman");
    exec.args(restore_argv(
        name,
        command.engine,
        command.user.as_deref(),
        command.database.as_deref(),
    ));
    let path = scratch.to_path_buf();
    let fed = pipe::stdin_from(exec, limits(ctx, &log), move |stdin| {
        let file = BufReader::new(File::open(&path)?);
        crypt::decrypt(&identity, file, stdin).map(|_| ())
    })
    .await;
    let mut tail = match fed {
        Ok(tail) => tail,
        Err(e) => return pipe_failed(e),
    };

    if command.engine == DatabaseEngine::Redis {
        match swap_redis(ctx, name, &log).await {
            Ok(more) => tail.extend(more),
            Err(outcome) => return outcome,
        }
    }
    Outcome::ok(ResultData::None {}, tail)
}

/// Shell scripts run inside the target container. User and database are positional
/// parameters; passwords come from the container's environment.
const PG_RESTORE: &str = concat!(
    r#"u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-$u}}"; "#,
    r#"PGPASSWORD="$POSTGRES_PASSWORD" exec pg_restore --clean --if-exists --no-owner -U "$u" -d "$d""#
);

const REDIS_ENV: &str = concat!(
    r#"set -e; [ -z "$REDIS_PASSWORD" ] || export REDISCLI_AUTH="$REDIS_PASSWORD"; "#,
    r#"cfg() { redis-cli --no-auth-warning --raw CONFIG GET "$1" 2>/dev/null | sed -n 2p; }; "#,
    r#"dir=$(cfg dir); dir=${dir:-/data}; file=$(cfg dbfilename); file=${file:-dump.rdb}; "#,
);

/// Stages the RDB next to the live one. Written from inside the container so it gets the
/// container's own ownership whatever the user namespace mapping is.
const REDIS_STAGE: &str = r#"cat > "$dir/.clify-restore.rdb""#;

/// Stops persistence so nothing overwrites the staged file, drops the AOF (it would win over
/// the RDB on start), moves the RDB into place and exits without saving. The unit restart
/// then loads it.
const REDIS_SWAP: &str = concat!(
    r#"redis-cli --no-auth-warning CONFIG SET save "" >&2; "#,
    r#"redis-cli --no-auth-warning CONFIG SET appendonly no >&2; "#,
    r#"rm -rf "$dir/appendonlydir" "$dir/appendonly.aof"; "#,
    r#"mv "$dir/.clify-restore.rdb" "$dir/$file"; "#,
    r#"redis-cli --no-auth-warning SHUTDOWN NOSAVE >&2 || true"#
);

pub fn restore_argv(
    container: &str,
    engine: DatabaseEngine,
    user: Option<&str>,
    database: Option<&str>,
) -> Vec<String> {
    let script = match engine {
        DatabaseEngine::Postgresql => PG_RESTORE.to_string(),
        DatabaseEngine::Redis => format!("{REDIS_ENV}{REDIS_STAGE}"),
    };
    let mut argv: Vec<String> = ["exec", "-i", container, "sh", "-c"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    argv.push(script);
    argv.extend(["sh", user.unwrap_or(""), database.unwrap_or("")].map(String::from));
    argv
}

pub fn redis_swap_argv(container: &str) -> Vec<String> {
    vec![
        "exec".into(),
        container.into(),
        "sh".into(),
        "-c".into(),
        format!("{REDIS_ENV}{REDIS_SWAP}"),
    ]
}

/// Quadlet generates `<name>.service` from `<name>.container`.
pub fn unit_name(container: &str) -> String {
    format!("{container}.service")
}

async fn swap_redis(ctx: &Ctx, name: &str, log: &Path) -> Result<Vec<String>, Outcome> {
    let options = || RunOptions {
        deadline: ctx.deadline,
        cancel: &ctx.cancel,
        log_file: Some(log),
        stdin: None,
        capture_stdout: false,
    };
    let mut swap = Command::new("podman");
    swap.args(redis_swap_argv(name));
    let swapped = process::run(swap, options()).await;

    // Restart whatever happened above, so redis is never left stopped.
    let mut restart = Command::new("systemctl");
    restart.args(["--user", "restart", &unit_name(name)]);
    let restarted = process::run(restart, options()).await;

    let mut tail = swapped.map_err(Outcome::from)?.tail;
    tail.extend(restarted.map_err(Outcome::from)?.tail);
    Ok(tail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postgres_restore_reads_stdin() {
        let argv = restore_argv(
            "db-production-db",
            DatabaseEngine::Postgresql,
            Some("app"),
            Some("app"),
        );
        assert_eq!(argv[..5], ["exec", "-i", "db-production-db", "sh", "-c"]);
        assert!(argv[5].contains("pg_restore --clean --if-exists --no-owner -U \"$u\" -d \"$d\""));
        assert_eq!(argv[6..], ["sh", "app", "app"]);
    }

    #[test]
    fn scripts_parse() {
        let scripts = [
            restore_argv("c", DatabaseEngine::Postgresql, None, None)[5].clone(),
            restore_argv("c", DatabaseEngine::Redis, None, None)[5].clone(),
            redis_swap_argv("c")[4].clone(),
        ];
        for script in scripts {
            let status = std::process::Command::new("sh")
                .args(["-n", "-c", &script])
                .status()
                .unwrap();
            assert!(status.success(), "{script}");
        }
    }

    #[test]
    fn redis_unit() {
        assert_eq!(unit_name("cache-redis"), "cache-redis.service");
    }
}
