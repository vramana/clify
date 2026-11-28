//! Run child processes with a deadline, cancellation and a bounded output tail.

use std::collections::VecDeque;
use std::path::Path;
use std::process::Stdio;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// Lines kept in memory and sent back in `result.tail`.
pub const TAIL_LINES: usize = 200;

#[derive(Debug, thiserror::Error)]
pub enum ProcessError {
    #[error("failed to start {program}: {source}")]
    Spawn {
        program: String,
        source: std::io::Error,
    },
    #[error("{program} exited with status {code:?}")]
    Exit {
        program: String,
        code: Option<i32>,
        tail: Vec<String>,
    },
    #[error("timed out")]
    Timeout { tail: Vec<String> },
    #[error("cancelled")]
    Cancelled { tail: Vec<String> },
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

impl ProcessError {
    pub fn tail(&self) -> &[String] {
        match self {
            ProcessError::Exit { tail, .. }
            | ProcessError::Timeout { tail }
            | ProcessError::Cancelled { tail } => tail,
            _ => &[],
        }
    }
}

#[derive(Debug, Default)]
pub struct Output {
    pub stdout: String,
    pub tail: Vec<String>,
}

pub struct RunOptions<'a> {
    pub deadline: Instant,
    pub cancel: &'a CancellationToken,
    /// Append combined output to this file (the command's full log).
    pub log_file: Option<&'a Path>,
    /// Bytes written to stdin, then stdin is closed.
    pub stdin: Option<Vec<u8>>,
    /// Keep stdout in `Output::stdout` instead of only the tail.
    pub capture_stdout: bool,
}

/// Runs `command`, streaming stdout and stderr line by line into the log file and tail.
/// The child is killed on timeout or cancellation.
pub async fn run(mut command: Command, options: RunOptions<'_>) -> Result<Output, ProcessError> {
    let program = command
        .as_std()
        .get_program()
        .to_string_lossy()
        .into_owned();
    command
        .stdin(if options.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|source| ProcessError::Spawn {
        program: program.clone(),
        source,
    })?;

    if let (Some(bytes), Some(mut stdin)) = (options.stdin, child.stdin.take()) {
        stdin.write_all(&bytes).await?;
        drop(stdin);
    }

    let mut log = match options.log_file {
        Some(path) => Some(
            tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .await?,
        ),
        None => None,
    };

    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let mut out_lines = BufReader::new(stdout).lines();
    let mut err_lines = BufReader::new(stderr).lines();
    let mut tail: VecDeque<String> = VecDeque::with_capacity(TAIL_LINES);
    let mut captured = String::new();
    let (mut out_open, mut err_open) = (true, true);

    let push = |line: String, tail: &mut VecDeque<String>| {
        if tail.len() == TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(line);
    };

    let status = loop {
        tokio::select! {
            line = out_lines.next_line(), if out_open => match line? {
                Some(line) => {
                    if let Some(f) = log.as_mut() { f.write_all(format!("{line}\n").as_bytes()).await?; }
                    if options.capture_stdout { captured.push_str(&line); captured.push('\n'); }
                    push(line, &mut tail);
                }
                None => out_open = false,
            },
            line = err_lines.next_line(), if err_open => match line? {
                Some(line) => {
                    if let Some(f) = log.as_mut() { f.write_all(format!("{line}\n").as_bytes()).await?; }
                    push(line, &mut tail);
                }
                None => err_open = false,
            },
            status = child.wait(), if !out_open && !err_open => break status?,
            _ = tokio::time::sleep_until(options.deadline) => {
                let _ = child.kill().await;
                return Err(ProcessError::Timeout { tail: tail.into() });
            }
            _ = options.cancel.cancelled() => {
                let _ = child.kill().await;
                return Err(ProcessError::Cancelled { tail: tail.into() });
            }
        }
    };

    let tail: Vec<String> = tail.into();
    if status.success() {
        Ok(Output {
            stdout: captured,
            tail,
        })
    } else {
        Err(ProcessError::Exit {
            program,
            code: status.code(),
            tail,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn opts(cancel: &CancellationToken) -> RunOptions<'_> {
        RunOptions {
            deadline: Instant::now() + Duration::from_secs(5),
            cancel,
            log_file: None,
            stdin: None,
            capture_stdout: true,
        }
    }

    #[tokio::test]
    async fn captures_output_and_exit_codes() {
        let cancel = CancellationToken::new();
        let mut ok = Command::new("sh");
        ok.args(["-c", "echo one; echo two >&2"]);
        let out = run(ok, opts(&cancel)).await.unwrap();
        assert_eq!(out.stdout, "one\n");
        assert_eq!(out.tail.len(), 2);

        let mut fail = Command::new("sh");
        fail.args(["-c", "echo boom; exit 3"]);
        match run(fail, opts(&cancel)).await {
            Err(ProcessError::Exit { code, tail, .. }) => {
                assert_eq!(code, Some(3));
                assert_eq!(tail, vec!["boom".to_string()]);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn times_out() {
        let cancel = CancellationToken::new();
        let mut slow = Command::new("sleep");
        slow.arg("10");
        let mut options = opts(&cancel);
        options.deadline = Instant::now() + Duration::from_millis(100);
        assert!(matches!(
            run(slow, options).await,
            Err(ProcessError::Timeout { .. })
        ));
    }
}
