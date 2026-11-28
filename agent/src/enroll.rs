//! `clify-agent enroll <control-url> <enrollment-token>`: exchange a one-time enrollment
//! token for a long-lived agent token and write `~/.config/clify/agent.toml`.

use std::path::Path;

use anyhow::{Context, bail};

use crate::config::AgentConfig;
use crate::protocol::{EnrollRequest, EnrollResponse};

pub fn enroll_url(control_url: &str) -> anyhow::Result<url::Url> {
    let mut url = url::Url::parse(control_url).context("invalid control URL")?;
    if !matches!(url.scheme(), "https" | "http") {
        bail!("control URL must be http(s)");
    }
    url.set_path("/agent/enroll");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// Origin of the control URL, stored in the config.
fn origin(control_url: &str) -> anyhow::Result<String> {
    let url = url::Url::parse(control_url)?;
    Ok(url.origin().ascii_serialization())
}

pub async fn enroll(control_url: &str, token: &str, config_file: &Path) -> anyhow::Result<()> {
    let url = enroll_url(control_url)?;
    let request = EnrollRequest {
        enrollment_token: token.to_string(),
        hostname: crate::connection::hostname(),
    };
    let response = reqwest::Client::new()
        .post(url.clone())
        .json(&request)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .with_context(|| format!("POST {url}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        bail!("enrollment refused ({status}): {}", body.trim());
    }
    let enrolled: EnrollResponse = response
        .json()
        .await
        .context("invalid enrollment response")?;
    let config = AgentConfig {
        control_url: origin(control_url)?,
        server_id: enrolled.server_id,
        agent_token: enrolled.agent_token,
    };
    write_config(config_file, &config)?;
    println!("enrolled as server {}", config.server_id);
    Ok(())
}

pub fn write_config(path: &Path, config: &AgentConfig) -> anyhow::Result<()> {
    if let Some(dir) = path.parent() {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    let text = toml::to_string(config)?;
    crate::fsutil::write_atomic(path, text.as_bytes(), 0o600)
        .with_context(|| format!("writing {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn writes_private_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".config/clify/agent.toml");
        let config = AgentConfig {
            control_url: origin("https://clify.example.com/setup?x=1").unwrap(),
            server_id: "srv_01".into(),
            agent_token: "tok".into(),
        };
        write_config(&path, &config).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let back = AgentConfig::load(&path).unwrap();
        assert_eq!(back.control_url, "https://clify.example.com");
        assert_eq!(back.agent_token, "tok");
        assert_eq!(
            enroll_url("http://localhost:8787/").unwrap().as_str(),
            "http://localhost:8787/agent/enroll"
        );
    }
}
