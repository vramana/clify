//! clify agent: runs as the unprivileged `deployer` user on each server.
//!
//! Subcommands:
//!   run                                  connect to the control plane and execute commands
//!   enroll <control-url> <token>         exchange a one-time enrollment token for an agent token
//!   verify-update <binary> <signature>   check a release signature (used by the root update timer)

mod commands;
mod config;
mod connection;
mod enroll;
mod fsutil;
mod manifest;
mod metrics;
mod monitor;
mod podman;
mod policy;
mod process;
mod protocol;
mod quadlet;
mod s3;
#[cfg(test)]
mod testutil;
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
        Some("run") => {
            let paths = config::Paths::from_env()?;
            let agent_config = config::AgentConfig::load(&paths.config_file)?;
            let (policy, policy_hash) = policy::Policy::load(&policy::policy_path())?;
            connection::run(agent_config, policy, policy_hash, paths).await
        }
        Some("enroll") => {
            let url = args.get(1).context("missing control URL")?;
            let token = args.get(2).context("missing enrollment token")?;
            let paths = config::Paths::from_env()?;
            enroll::enroll(url, token, &paths.config_file).await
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
            "usage: clify-agent run | enroll <control-url> <token> | verify-update <binary> <signature> | --version"
        ),
    }
}
