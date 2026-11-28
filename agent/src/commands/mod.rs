//! Command execution. One module per command; `run` dispatches.
//!
//! Every command:
//! - checks the local policy before touching podman (code `policy_denied`),
//! - writes its full output to `<log_dir>/<id>.log` and returns the last lines in `tail`,
//! - stops at `ctx.deadline` (code `timeout`) or when `ctx.cancel` fires (code `cancelled`).

use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::config::Paths;
use crate::policy::Policy;
use crate::process::ProcessError;
use crate::protocol::{Command, CommandError, ErrorCode, ResultData};

mod backup;
mod build;
mod cleanup;
mod command_log;
mod common;
mod deploy;
mod health;
mod logs;
mod remove;
mod restore;
mod stop;
mod tunnel;

/// Phase updates for the connection loop, which sends at most one `progress` frame per second.
#[derive(Clone)]
pub struct Progress {
    id: String,
    tx: mpsc::UnboundedSender<(String, String)>,
}

impl Progress {
    pub fn new(id: String, tx: mpsc::UnboundedSender<(String, String)>) -> Self {
        Self { id, tx }
    }

    pub fn phase(&self, phase: &str) {
        let _ = self.tx.send((self.id.clone(), phase.to_string()));
    }
}

/// Podman container name for a container of a group. Quadlet sets `ContainerName=` to this,
/// and build, backup and restore address containers by it.
pub fn container_name(group_id: &str, container: &str) -> String {
    format!("{group_id}-{container}")
}

/// Local image tag prefix for builds: `localhost/clify/<group id>:<commit>`.
pub const LOCAL_IMAGE_PREFIX: &str = "localhost/clify/";

pub struct Ctx {
    pub id: String,
    pub policy: Arc<Policy>,
    pub paths: Arc<Paths>,
    pub progress: Progress,
    pub cancel: CancellationToken,
    pub deadline: Instant,
}

impl Ctx {
    /// Full log of this command.
    pub fn log_file(&self) -> PathBuf {
        self.paths.log_dir.join(format!("{}.log", self.id))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub ok: bool,
    pub error: Option<CommandError>,
    pub tail: Vec<String>,
    pub data: ResultData,
}

impl Outcome {
    pub fn ok(data: ResultData, tail: Vec<String>) -> Self {
        Self {
            ok: true,
            error: None,
            tail,
            data,
        }
    }

    pub fn fail(code: ErrorCode, message: impl Into<String>, tail: Vec<String>) -> Self {
        Self {
            ok: false,
            error: Some(CommandError {
                code,
                message: message.into(),
            }),
            tail,
            data: ResultData::None {},
        }
    }

    pub fn policy_denied(message: impl Into<String>) -> Self {
        Self::fail(ErrorCode::PolicyDenied, message, Vec::new())
    }

    pub fn not_implemented(tag: &str) -> Self {
        Self::fail(
            ErrorCode::Invalid,
            format!("{tag} is not implemented yet"),
            Vec::new(),
        )
    }
}

impl From<ProcessError> for Outcome {
    fn from(error: ProcessError) -> Self {
        let tail = error.tail().to_vec();
        let code = match error {
            ProcessError::Timeout { .. } => ErrorCode::Timeout,
            ProcessError::Cancelled { .. } => ErrorCode::Cancelled,
            _ => ErrorCode::Failed,
        };
        Outcome::fail(code, error.to_string(), tail)
    }
}

/// Serial commands run one at a time in arrival order; the others run concurrently.
pub fn is_serial(command: &Command) -> bool {
    !matches!(
        command,
        Command::Logs(_) | Command::Health(_) | Command::Log(_)
    )
}

/// The group a command acts on, for events about it.
pub fn group_id(command: &Command) -> Option<&str> {
    match command {
        Command::Build(c) => Some(&c.group_id),
        Command::Deploy(c) => Some(&c.group.id),
        Command::Stop(c) | Command::Health(c) => Some(&c.group_id),
        Command::Remove(c) => Some(&c.group_id),
        Command::Logs(c) => Some(&c.group_id),
        Command::Backup(c) => Some(&c.group_id),
        Command::Restore(c) => Some(&c.group_id),
        Command::Cleanup(_) | Command::Log(_) | Command::Tunnel(_) => None,
    }
}

pub async fn run(command: Command, ctx: Ctx) -> Outcome {
    match &command {
        Command::Build(c) => build::run(c, &ctx).await,
        Command::Deploy(c) => deploy::run(c, &ctx).await,
        Command::Stop(c) => stop::run(c, &ctx).await,
        Command::Remove(c) => remove::run(c, &ctx).await,
        Command::Logs(c) => logs::run(c, &ctx).await,
        Command::Health(c) => health::run(c, &ctx).await,
        Command::Backup(c) => backup::run(c, &ctx).await,
        Command::Restore(c) => restore::run(c, &ctx).await,
        Command::Cleanup(c) => cleanup::run(c, &ctx).await,
        Command::Log(c) => command_log::run(c, &ctx).await,
        Command::Tunnel(c) => tunnel::run(c, &ctx).await,
    }
}
