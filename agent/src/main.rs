//! clify agent: runs as the unprivileged `deployer` user on each server.
//!
//! Subcommands:
//!   run                                  connect to the control plane and execute commands
//!   enroll <control-url> <token>         exchange a one-time enrollment token for an agent token
//!   verify-update <binary> <signature>   check a release signature (used by the root update timer)

// Remove once every module is wired into `run`.
#![allow(dead_code)]

mod commands;
mod config;
mod policy;
mod process;
mod protocol;
mod update;

use anyhow::{Context, bail};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("run") => bail!("run is not implemented yet"),
        Some("enroll") => {
            let _url = args.get(1).context("missing control URL")?;
            let _token = args.get(2).context("missing enrollment token")?;
            bail!("enroll is not implemented yet")
        }
        Some("verify-update") => {
            let binary = args.get(1).context("missing binary path")?;
            let signature = args.get(2).context("missing signature path")?;
            update::verify(
                std::path::Path::new(binary),
                std::path::Path::new(signature),
            )
        }
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => bail!(
            "usage: clify-agent run | enroll <control-url> <token> | verify-update <binary> <signature>"
        ),
    }
}
