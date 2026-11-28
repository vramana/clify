//! `build`: download a GitHub tarball, extract it safely and run `podman build` in a capped
//! cgroup. Dockerfile and context paths are relative to the repository root.

use std::future::Future;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::Instant;

use super::{Ctx, LOCAL_IMAGE_PREFIX, Outcome};
use crate::process::{self, RunOptions};
use crate::protocol::{BuildCommand, ErrorCode, ResultData};

mod archive;

/// Largest tarball accepted from GitHub.
pub const MAX_TARBALL_BYTES: u64 = 2 * 1024 * 1024 * 1024;

pub async fn run(command: &BuildCommand, ctx: &Ctx) -> Outcome {
    if !super::backup::safe_id(&ctx.id) {
        return Outcome::fail(ErrorCode::Invalid, "invalid command id", Vec::new());
    }
    if let Err(message) = validate(command) {
        return Outcome::fail(ErrorCode::Invalid, message, Vec::new());
    }
    let cap = ctx.policy.build_memory_max_mb;
    match std::fs::read_to_string("/proc/meminfo")
        .ok()
        .as_deref()
        .and_then(mem_available_mb)
    {
        Some(available) if available < u64::from(cap) => {
            return Outcome::fail(
                ErrorCode::InsufficientMemory,
                format!("{available} MB available, builds need {cap} MB"),
                Vec::new(),
            );
        }
        Some(_) => {}
        None => {
            return Outcome::fail(
                ErrorCode::Failed,
                "cannot read MemAvailable from /proc/meminfo",
                Vec::new(),
            );
        }
    }

    let work = ctx.paths.work_dir.join(&ctx.id);
    let outcome = build_in(command, ctx, &work).await;
    if let Err(e) = tokio::fs::remove_dir_all(&work).await
        && e.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!("cannot remove {}: {e}", work.display());
    }
    outcome
}

async fn build_in(command: &BuildCommand, ctx: &Ctx, work: &Path) -> Outcome {
    let deadline = ctx
        .deadline
        .min(Instant::now() + Duration::from_secs(u64::from(command.timeout_sec)));
    if let Err(e) = tokio::fs::create_dir_all(work.join("src")).await {
        return failed(format!("cannot create {}: {e}", work.display()));
    }
    let tarball = work.join("source.tar.gz");

    ctx.progress.phase("downloading");
    let download = download_tarball(&command.source.tarball_url, &command.source.token, &tarball);
    if let Err(outcome) = bounded(ctx, deadline, download).await {
        return outcome;
    }

    ctx.progress.phase("extracting");
    let (archive_path, dest) = (tarball.clone(), work.join("src"));
    let extract = async move {
        tokio::task::spawn_blocking(move || archive::extract_tarball(&archive_path, &dest))
            .await
            .context("extraction task failed")?
    };
    let root = match bounded(ctx, deadline, extract).await {
        Ok(root) => root,
        Err(outcome) => return outcome,
    };
    let _ = tokio::fs::remove_file(&tarball).await;
    let dockerfile = match archive::resolve_inside(&root, &command.dockerfile, false) {
        Ok(p) => p,
        Err(e) => return Outcome::fail(ErrorCode::Invalid, e.to_string(), Vec::new()),
    };
    let context = match archive::resolve_inside(&root, &command.context, true) {
        Ok(p) => p,
        Err(e) => return Outcome::fail(ErrorCode::Invalid, e.to_string(), Vec::new()),
    };

    ctx.progress.phase("building");
    let log = ctx.log_file();
    let mut build = Command::new("systemd-run");
    build.args(build_argv(
        command,
        ctx.policy.build_memory_max_mb,
        &dockerfile,
        &context,
    ));
    let output = match process::run(
        build,
        RunOptions {
            deadline,
            cancel: &ctx.cancel,
            log_file: Some(&log),
            stdin: None,
            capture_stdout: false,
        },
    )
    .await
    {
        Ok(output) => output,
        Err(e) => return e.into(),
    };

    let mut inspect = Command::new("podman");
    inspect.args([
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        &command.image_tag,
    ]);
    let id = match process::run(
        inspect,
        RunOptions {
            deadline,
            cancel: &ctx.cancel,
            log_file: Some(&log),
            stdin: None,
            capture_stdout: true,
        },
    )
    .await
    {
        Ok(out) => out.stdout.trim().to_string(),
        Err(e) => return e.into(),
    };
    let image_id = if id.starts_with("sha256:") {
        id
    } else {
        format!("sha256:{id}")
    };
    Outcome::ok(
        ResultData::Build {
            image: command.image_tag.clone(),
            image_id,
        },
        output.tail,
    )
}

fn failed(message: impl Into<String>) -> Outcome {
    Outcome::fail(ErrorCode::Failed, message, Vec::new())
}

/// Runs `fut` until it finishes, the deadline passes or the command is cancelled.
pub(super) async fn bounded<T>(
    ctx: &Ctx,
    deadline: Instant,
    fut: impl Future<Output = anyhow::Result<T>>,
) -> Result<T, Outcome> {
    tokio::select! {
        result = fut => result.map_err(|e| failed(format!("{e:#}"))),
        _ = tokio::time::sleep_until(deadline) => {
            Err(Outcome::fail(ErrorCode::Timeout, "timed out", Vec::new()))
        }
        _ = ctx.cancel.cancelled() => {
            Err(Outcome::fail(ErrorCode::Cancelled, "cancelled", Vec::new()))
        }
    }
}

pub fn validate(command: &BuildCommand) -> Result<(), String> {
    let prefix = format!("{LOCAL_IMAGE_PREFIX}{}:", command.group_id);
    let Some(tag) = command.image_tag.strip_prefix(&prefix) else {
        return Err(format!("image tag must start with {prefix}"));
    };
    let tag_ok = !tag.is_empty()
        && tag.len() <= 128
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    let group_ok = !command.group_id.is_empty()
        && command
            .group_id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_'));
    if !tag_ok || !group_ok {
        return Err(format!("invalid image tag {}", command.image_tag));
    }
    if let Some(name) = command.build_args.keys().find(|k| !valid_arg_name(k)) {
        return Err(format!("invalid build argument name {name:?}"));
    }
    if !command.source.tarball_url.starts_with("https://") {
        return Err("tarball URL must be https".into());
    }
    Ok(())
}

fn valid_arg_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `MemAvailable` in MB from the contents of `/proc/meminfo`.
pub fn mem_available_mb(meminfo: &str) -> Option<u64> {
    meminfo.lines().find_map(|line| {
        let rest = line.strip_prefix("MemAvailable:")?;
        let kb: u64 = rest.trim().strip_suffix("kB")?.trim().parse().ok()?;
        Some(kb / 1024)
    })
}

/// Arguments for `systemd-run`: a transient scope with the memory cap, no swap, and the
/// highest OOM score so the kernel kills the build before any service.
pub fn build_argv(
    command: &BuildCommand,
    memory_mb: u32,
    dockerfile: &Path,
    context: &Path,
) -> Vec<String> {
    let mut argv: Vec<String> = [
        "--user",
        "--scope",
        "--quiet",
        "-p",
        &format!("MemoryMax={memory_mb}M"),
        "-p",
        "MemorySwapMax=0",
        "-p",
        "OOMScoreAdjust=1000",
        "--",
        "podman",
        "build",
        "--pull=newer",
        "--layers",
        "-f",
        &dockerfile.to_string_lossy(),
        "-t",
        &command.image_tag,
        "--label",
        &format!("clify.group={}", command.group_id),
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    for (k, v) in &command.build_args {
        argv.push("--build-arg".into());
        argv.push(format!("{k}={v}"));
    }
    argv.push(context.to_string_lossy().into_owned());
    argv
}

async fn download_tarball(url: &str, token: &str, dest: &Path) -> anyhow::Result<()> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .user_agent(concat!("clify-agent/", env!("CARGO_PKG_VERSION")))
        .build()?;
    let response = client
        .get(url)
        .bearer_auth(token)
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .context("tarball request failed")?;
    let status = response.status();
    if !status.is_success() {
        bail!("tarball download failed with {status}");
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_TARBALL_BYTES)
    {
        bail!("tarball is larger than 2 GiB");
    }
    let mut file = tokio::fs::File::create(dest).await?;
    let mut stream = response.bytes_stream();
    let mut size = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("tarball download interrupted")?;
        size += chunk.len() as u64;
        if size > MAX_TARBALL_BYTES {
            bail!("tarball is larger than 2 GiB");
        }
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::BuildSource;
    use std::collections::BTreeMap;

    fn command() -> BuildCommand {
        BuildCommand {
            group_id: "api-production".into(),
            source: BuildSource {
                tarball_url: "https://api.github.com/repos/acme/api/tarball/3f2c1a9".into(),
                token: "ghs_x".into(),
                commit_sha: "3f2c1a9".into(),
            },
            dockerfile: "Dockerfile".into(),
            context: ".".into(),
            build_args: BTreeMap::from([("NODE_ENV".into(), "production".into())]),
            image_tag: "localhost/clify/api-production:3f2c1a9".into(),
            timeout_sec: 1800,
        }
    }

    #[test]
    fn accepts_valid_commands() {
        assert_eq!(validate(&command()), Ok(()));
    }

    #[test]
    fn rejects_foreign_image_tags() {
        for tag in [
            "docker.io/library/nginx:latest",
            "localhost/clify/other-group:1",
            "localhost/clify/api-production",
            "localhost/clify/api-production:",
            "localhost/clify/api-production:a b",
            "localhost/clify/api-production-x:1",
        ] {
            let mut c = command();
            c.image_tag = tag.into();
            assert!(validate(&c).is_err(), "{tag}");
        }
    }

    #[test]
    fn rejects_bad_build_args_and_urls() {
        let mut c = command();
        c.build_args.insert("A=B".into(), "x".into());
        assert!(validate(&c).is_err());
        let mut c = command();
        c.source.tarball_url = "http://example.com/x".into();
        assert!(validate(&c).is_err());
    }

    #[test]
    fn parses_meminfo() {
        let meminfo = "MemTotal:        8048576 kB\nMemFree:          123456 kB\nMemAvailable:    2097152 kB\n";
        assert_eq!(mem_available_mb(meminfo), Some(2048));
        assert_eq!(mem_available_mb("MemTotal: 1 kB\n"), None);
        assert_eq!(mem_available_mb("MemAvailable: lots\n"), None);
    }

    #[test]
    fn builds_systemd_run_argv() {
        let argv = build_argv(
            &command(),
            1536,
            Path::new("/w/src/top/Dockerfile"),
            Path::new("/w/src/top"),
        );
        assert_eq!(
            argv.join(" "),
            "--user --scope --quiet -p MemoryMax=1536M -p MemorySwapMax=0 -p OOMScoreAdjust=1000 \
             -- podman build --pull=newer --layers -f /w/src/top/Dockerfile \
             -t localhost/clify/api-production:3f2c1a9 --label clify.group=api-production \
             --build-arg NODE_ENV=production /w/src/top"
        );
    }
}
