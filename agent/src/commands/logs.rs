//! Recent container output, merged across containers and streams by timestamp, each line
//! prefixed with the container name.

use std::process::Stdio;

use super::common::manifest_or_units;
use super::{Ctx, Outcome, container_name};
use crate::policy::check_name;
use crate::protocol::{ErrorCode, LogsCommand, ResultData};

pub async fn run(command: &LogsCommand, ctx: &Ctx) -> Outcome {
    if let Err(v) = check_name("group", &command.group_id) {
        return Outcome::policy_denied(v.0);
    }
    let containers: Vec<String> = match &command.container {
        Some(c) => {
            if let Err(v) = check_name("container", c) {
                return Outcome::policy_denied(v.0);
            }
            vec![c.clone()]
        }
        None => match manifest_or_units(ctx, &command.group_id) {
            Some(m) => m.containers.into_iter().map(|c| c.name).collect(),
            None => {
                return Outcome::fail(
                    ErrorCode::Invalid,
                    format!("group {} is not deployed on this server", command.group_id),
                    Vec::new(),
                );
            }
        },
    };

    let mut lines: Vec<(String, String)> = Vec::new();
    for c in &containers {
        let name = container_name(&command.group_id, c);
        let tail = command.tail.to_string();
        let mut args = vec!["logs", "--timestamps", "--tail", tail.as_str()];
        let since = command.since_sec.map(|s| format!("{s}s"));
        if let Some(since) = &since {
            args.extend(["--since", since.as_str()]);
        }
        args.push(&name);
        let mut cmd = tokio::process::Command::new("podman");
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let output = tokio::select! {
            out = cmd.output() => out,
            _ = ctx.cancel.cancelled() => return Outcome::fail(ErrorCode::Cancelled, "cancelled", Vec::new()),
            _ = tokio::time::sleep_until(ctx.deadline) => return Outcome::fail(ErrorCode::Timeout, "timed out", Vec::new()),
        };
        match output {
            Ok(out) if out.status.success() => {
                for stream in [&out.stdout, &out.stderr] {
                    for line in String::from_utf8_lossy(stream).lines() {
                        lines.push(split_timestamp(c, line));
                    }
                }
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr);
                let reason = err.lines().last().unwrap_or("podman logs failed");
                lines.push((String::new(), format!("{c} | {reason}")));
            }
            Err(e) => return Outcome::fail(ErrorCode::Failed, format!("podman: {e}"), Vec::new()),
        }
    }
    Outcome::ok(
        ResultData::Logs {
            lines: merge(lines, command.tail as usize),
        },
        Vec::new(),
    )
}

/// `(timestamp, "<container> | <timestamp> <text>")` from a `podman logs --timestamps` line.
fn split_timestamp(container: &str, line: &str) -> (String, String) {
    let ts = line.split_once(' ').map(|(ts, _)| ts).unwrap_or("");
    (ts.to_string(), format!("{container} | {line}"))
}

/// Orders by timestamp (stable, so lines of one stream keep their order) and keeps the last.
fn merge(mut lines: Vec<(String, String)>, tail: usize) -> Vec<String> {
    lines.sort_by(|a, b| a.0.cmp(&b.0));
    let skip = lines.len().saturating_sub(tail);
    lines.into_iter().skip(skip).map(|(_, l)| l).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_by_timestamp() {
        let lines = vec![
            split_timestamp("app", "2026-01-01T00:00:02.000000000Z b"),
            split_timestamp("app", "2026-01-01T00:00:03.000000000Z c"),
            split_timestamp("db", "2026-01-01T00:00:01.000000000Z a"),
            split_timestamp("db", "2026-01-01T00:00:02.000000000Z b2"),
        ];
        assert_eq!(
            merge(lines.clone(), 10),
            vec![
                "db | 2026-01-01T00:00:01.000000000Z a",
                "app | 2026-01-01T00:00:02.000000000Z b",
                "db | 2026-01-01T00:00:02.000000000Z b2",
                "app | 2026-01-01T00:00:03.000000000Z c",
            ]
        );
        assert_eq!(
            merge(lines, 1),
            vec!["app | 2026-01-01T00:00:03.000000000Z c"]
        );
    }
}
