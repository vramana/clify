//! Binary pipes between a child process and blocking code (age encryption and decryption run
//! on a blocking thread; the child's stdio stays async). `crate::process::run` is line based,
//! so dumps and restores use these instead.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::process::TAIL_LINES;

#[derive(Debug, thiserror::Error)]
pub enum PipeError {
    #[error("failed to start {program}: {source}")]
    Spawn { program: String, source: io::Error },
    #[error("{program} exited with status {code:?}")]
    Exit {
        program: String,
        code: Option<i32>,
        tail: Vec<String>,
    },
    #[error("{message}")]
    Stream { message: String, tail: Vec<String> },
    #[error("timed out")]
    Timeout { tail: Vec<String> },
    #[error("cancelled")]
    Cancelled { tail: Vec<String> },
    #[error(transparent)]
    Io(#[from] io::Error),
}

impl PipeError {
    pub fn tail(&self) -> Vec<String> {
        match self {
            PipeError::Exit { tail, .. }
            | PipeError::Stream { tail, .. }
            | PipeError::Timeout { tail }
            | PipeError::Cancelled { tail } => tail.clone(),
            _ => Vec::new(),
        }
    }
}

pub struct Limits<'a> {
    pub deadline: Instant,
    pub cancel: &'a CancellationToken,
    pub log_file: &'a Path,
}

type Tail = Arc<Mutex<VecDeque<String>>>;

fn snapshot(tail: &Tail) -> Vec<String> {
    tail.lock()
        .map(|t| t.iter().cloned().collect())
        .unwrap_or_default()
}

/// Copies a child's text output line by line into the log file and the shared tail.
fn pump_lines(
    reader: impl AsyncRead + Unpin + Send + 'static,
    log_file: &Path,
    tail: Tail,
) -> tokio::task::JoinHandle<io::Result<()>> {
    let log_file = log_file.to_path_buf();
    tokio::spawn(async move {
        let mut log = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_file)
            .await?;
        let mut lines = BufReader::new(reader).lines();
        while let Some(line) = lines.next_line().await? {
            log.write_all(format!("{line}\n").as_bytes()).await?;
            if let Ok(mut t) = tail.lock() {
                if t.len() == TAIL_LINES {
                    t.pop_front();
                }
                t.push_back(line);
            }
        }
        Ok(())
    })
}

fn spawn(mut command: Command, stdin: bool) -> Result<(Child, String), PipeError> {
    let program = command
        .as_std()
        .get_program()
        .to_string_lossy()
        .into_owned();
    command
        .stdin(if stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = command.spawn().map_err(|source| PipeError::Spawn {
        program: program.clone(),
        source,
    })?;
    Ok((child, program))
}

/// `Read` over chunks sent from async code.
struct ChannelReader {
    rx: mpsc::Receiver<Bytes>,
    current: Bytes,
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while self.current.is_empty() {
            match self.rx.blocking_recv() {
                Some(chunk) => self.current = chunk,
                None => return Ok(0),
            }
        }
        let n = buf.len().min(self.current.len());
        buf[..n].copy_from_slice(&self.current.split_to(n));
        Ok(n)
    }
}

/// `Write` that hands chunks to async code.
struct ChannelWriter {
    tx: mpsc::Sender<Bytes>,
}

impl Write for ChannelWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.tx
            .blocking_send(Bytes::copy_from_slice(buf))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "child stdin closed"))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Runs `command` and feeds its stdout to `consume` on a blocking thread. Stderr goes to the
/// log. Fails if either side fails.
pub async fn stdout_to<T, F>(
    command: Command,
    limits: Limits<'_>,
    consume: F,
) -> Result<T, PipeError>
where
    T: Send + 'static,
    F: FnOnce(&mut dyn Read) -> io::Result<T> + Send + 'static,
{
    let (mut child, program) = spawn(command, false)?;
    let tail: Tail = Arc::default();
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let err_pump = pump_lines(stderr, limits.log_file, tail.clone());

    let (tx, rx) = mpsc::channel::<Bytes>(16);
    let consumer = tokio::task::spawn_blocking(move || {
        let mut reader = ChannelReader {
            rx,
            current: Bytes::new(),
        };
        consume(&mut reader)
    });

    let copy = async {
        let mut buf = vec![0u8; 64 * 1024];
        let mut tx = Some(tx);
        loop {
            let n = stdout.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            // After a consumer error keep draining, so the child never blocks on a full pipe.
            if let Some(sender) = &tx
                && sender
                    .send(Bytes::copy_from_slice(&buf[..n]))
                    .await
                    .is_err()
            {
                tx = None;
            }
        }
        drop(tx);
        child.wait().await
    };
    let status = tokio::select! {
        status = copy => status?,
        _ = tokio::time::sleep_until(limits.deadline) => {
            return Err(PipeError::Timeout { tail: snapshot(&tail) });
        }
        _ = limits.cancel.cancelled() => {
            return Err(PipeError::Cancelled { tail: snapshot(&tail) });
        }
    };
    let _ = err_pump.await;
    let consumed = consumer
        .await
        .map_err(|e| io::Error::other(format!("consumer panicked: {e}")))?;
    if !status.success() {
        return Err(PipeError::Exit {
            program,
            code: status.code(),
            tail: snapshot(&tail),
        });
    }
    consumed.map_err(|e| PipeError::Stream {
        message: e.to_string(),
        tail: snapshot(&tail),
    })
}

/// Runs `command` with stdin produced by `produce` on a blocking thread. Stdout and stderr
/// go to the log.
pub async fn stdin_from<F>(
    command: Command,
    limits: Limits<'_>,
    produce: F,
) -> Result<Vec<String>, PipeError>
where
    F: FnOnce(&mut dyn Write) -> io::Result<()> + Send + 'static,
{
    let (mut child, program) = spawn(command, true)?;
    let tail: Tail = Arc::default();
    let mut stdin = child.stdin.take().expect("stdin is piped");
    let out_pump = pump_lines(
        child.stdout.take().expect("stdout is piped"),
        limits.log_file,
        tail.clone(),
    );
    let err_pump = pump_lines(
        child.stderr.take().expect("stderr is piped"),
        limits.log_file,
        tail.clone(),
    );

    let (tx, mut rx) = mpsc::channel::<Bytes>(16);
    let producer = tokio::task::spawn_blocking(move || {
        let mut writer = ChannelWriter { tx };
        produce(&mut writer)
    });

    let feed = async {
        let mut write_error = None;
        while let Some(chunk) = rx.recv().await {
            if let Err(e) = stdin.write_all(&chunk).await {
                write_error = Some(e);
                break;
            }
        }
        drop(rx);
        let _ = stdin.shutdown().await;
        drop(stdin);
        (child.wait().await, write_error)
    };
    let (status, write_error) = tokio::select! {
        result = feed => result,
        _ = tokio::time::sleep_until(limits.deadline) => {
            return Err(PipeError::Timeout { tail: snapshot(&tail) });
        }
        _ = limits.cancel.cancelled() => {
            return Err(PipeError::Cancelled { tail: snapshot(&tail) });
        }
    };
    let status = status?;
    let _ = out_pump.await;
    let _ = err_pump.await;
    let produced = producer
        .await
        .map_err(|e| io::Error::other(format!("producer panicked: {e}")))?;
    if !status.success() {
        return Err(PipeError::Exit {
            program,
            code: status.code(),
            tail: snapshot(&tail),
        });
    }
    if let Err(e) = produced {
        return Err(PipeError::Stream {
            message: e.to_string(),
            tail: snapshot(&tail),
        });
    }
    if let Some(e) = write_error {
        return Err(PipeError::Stream {
            message: format!("writing to {program}: {e}"),
            tail: snapshot(&tail),
        });
    }
    Ok(snapshot(&tail))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn sh(script: &str) -> Command {
        let mut c = Command::new("sh");
        c.args(["-c", script]);
        c
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn streams_stdout_and_logs_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let cancel = CancellationToken::new();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(10),
            cancel: &cancel,
            log_file: &log,
        };
        let out = stdout_to(sh("echo note >&2; head -c 300000 /dev/zero"), limits, |r| {
            let mut v = Vec::new();
            r.read_to_end(&mut v)?;
            Ok(v.len())
        })
        .await
        .unwrap();
        assert_eq!(out, 300000);
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "note\n");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reports_child_failure() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let cancel = CancellationToken::new();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(10),
            cancel: &cancel,
            log_file: &log,
        };
        let err = stdout_to(sh("echo boom >&2; exit 4"), limits, |r| {
            io::copy(r, &mut io::sink())
        })
        .await
        .unwrap_err();
        assert!(matches!(err, PipeError::Exit { code: Some(4), .. }));
        assert_eq!(err.tail(), vec!["boom".to_string()]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn feeds_stdin() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let target = dir.path().join("out");
        let cancel = CancellationToken::new();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(10),
            cancel: &cancel,
            log_file: &log,
        };
        let script = format!("cat > '{}'; echo done", target.display());
        let tail = stdin_from(sh(&script), limits, |w| {
            for _ in 0..100 {
                w.write_all(&[7u8; 10_000])?;
            }
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(tail, vec!["done".to_string()]);
        assert_eq!(std::fs::read(&target).unwrap().len(), 1_000_000);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn producer_errors_fail_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let cancel = CancellationToken::new();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_secs(10),
            cancel: &cancel,
            log_file: &log,
        };
        let err = stdin_from(sh("cat > /dev/null"), limits, |w| {
            w.write_all(b"partial")?;
            Err(io::Error::other("bad ciphertext"))
        })
        .await
        .unwrap_err();
        assert!(matches!(err, PipeError::Stream { .. }));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn times_out() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let cancel = CancellationToken::new();
        let limits = Limits {
            deadline: Instant::now() + Duration::from_millis(200),
            cancel: &cancel,
            log_file: &log,
        };
        let err = stdout_to(sh("sleep 10"), limits, |r| io::copy(r, &mut io::sink()))
            .await
            .unwrap_err();
        assert!(matches!(err, PipeError::Timeout { .. }));
    }
}
