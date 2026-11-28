//! Local policy enforced by the agent, whatever the control plane asks for.
//!
//! Lives at `/etc/clify/policy.toml`, owned by root, so a compromised control plane or
//! `deployer` account cannot change it.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::commands::LOCAL_IMAGE_PREFIX;
use crate::config::POLICY_PATH;
use crate::protocol::Group;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct Policy {
    pub version: u32,
    /// Registry prefixes images may come from. `localhost/clify` covers local builds.
    pub allowed_registries: Vec<String>,
    /// Capabilities containers may add (they only apply inside the user namespace).
    pub allowed_cap_add: Vec<String>,
    pub max_container_memory_mb: u32,
    /// Memory cap for one build. Builds are refused when less than this is available.
    pub build_memory_max_mb: u32,
    /// Inclusive range for host ports bound to 127.0.0.1.
    pub host_port_range: (u16, u16),
}

/// A request the policy refuses. The message names the offending value.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct Violation(pub String);

fn deny<T>(message: impl Into<String>) -> Result<T, Violation> {
    Err(Violation(message.into()))
}

/// Policy file path: `CLIFY_POLICY` (tests) or `/etc/clify/policy.toml`.
pub fn policy_path() -> PathBuf {
    std::env::var_os("CLIFY_POLICY")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(POLICY_PATH))
}

impl Policy {
    /// Reads, parses and validates the policy. Returns it with the sha256 (hex) of the file,
    /// reported in `hello.policyHash`.
    pub fn load(path: &Path) -> anyhow::Result<(Policy, String)> {
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        let policy = Self::parse(&bytes)?;
        Ok((policy, hex::encode(Sha256::digest(&bytes))))
    }

    pub fn parse(bytes: &[u8]) -> anyhow::Result<Policy> {
        let text = std::str::from_utf8(bytes).context("policy is not UTF-8")?;
        let policy: Policy = toml::from_str(text).context("invalid policy")?;
        policy.validate()?;
        Ok(policy)
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        if self.version != 1 {
            bail!("unsupported policy version {}", self.version);
        }
        if self.max_container_memory_mb == 0 || self.build_memory_max_mb == 0 {
            bail!("memory caps must be positive");
        }
        let (lo, hi) = self.host_port_range;
        if lo < 1024 || lo > hi {
            bail!("host_port_range must be within 1024..=65535 and ordered, got {lo}..{hi}");
        }
        for registry in &self.allowed_registries {
            if registry.is_empty()
                || registry.contains("://")
                || registry.chars().any(char::is_whitespace)
            {
                bail!("invalid registry prefix {registry:?}");
            }
        }
        for cap in &self.allowed_cap_add {
            let cap = normalize_cap(cap);
            if cap == "ALL" || !cap.chars().all(|c| c.is_ascii_uppercase() || c == '_') {
                bail!("invalid capability {cap:?}");
            }
        }
        Ok(())
    }

    /// Checks that `image` comes from an allowed registry. `localhost/clify/...` images are
    /// only accepted when `allow_local` (deploying a local build), and no other `localhost/`.
    pub fn check_image(&self, image: &str, allow_local: bool) -> Result<String, Violation> {
        let normalized = normalize_image(image)?;
        if normalized.starts_with("localhost/")
            && (!allow_local || !normalized.starts_with(LOCAL_IMAGE_PREFIX))
        {
            return deny(format!("image {image} is not a local build"));
        }
        let allowed = self.allowed_registries.iter().any(|prefix| {
            let prefix = prefix.trim_end_matches('/');
            normalized == prefix || normalized.starts_with(&format!("{prefix}/"))
        });
        if !allowed {
            return deny(format!(
                "image {normalized} is not from an allowed registry"
            ));
        }
        Ok(normalized)
    }

    pub fn check_cap_add(&self, caps: &[String]) -> Result<(), Violation> {
        let allowed: BTreeSet<String> = self
            .allowed_cap_add
            .iter()
            .map(|c| normalize_cap(c))
            .collect();
        for cap in caps {
            let cap = normalize_cap(cap);
            if cap == "ALL" || !allowed.contains(&cap) {
                return deny(format!("capability {cap} is not allowed"));
            }
        }
        Ok(())
    }

    pub fn check_memory(&self, memory_mb: u32) -> Result<(), Violation> {
        if memory_mb == 0 {
            return deny("memory limit is required");
        }
        if memory_mb > self.max_container_memory_mb {
            return deny(format!(
                "memory {memory_mb} MiB exceeds the policy maximum of {} MiB",
                self.max_container_memory_mb
            ));
        }
        Ok(())
    }

    pub fn check_host_port(&self, port: u16) -> Result<(), Violation> {
        let (lo, hi) = self.host_port_range;
        if port < lo || port > hi {
            return deny(format!("host port {port} is outside {lo}-{hi}"));
        }
        Ok(())
    }

    /// Every policy check for a deploy spec.
    pub fn check_group(&self, group: &Group) -> Result<(), Violation> {
        check_name("group", &group.id)?;
        check_name("network", &group.env_network)?;
        for volume in &group.volumes {
            check_name("volume", &volume.name)?;
        }
        let mut names = BTreeSet::new();
        let mut host_ports = BTreeSet::new();
        for container in &group.containers {
            check_name("container", &container.name)?;
            if !names.insert(container.name.as_str()) {
                return deny(format!("container {} is declared twice", container.name));
            }
            let at = |v: Violation| Violation(format!("{}: {}", container.name, v.0));
            self.check_image(&container.image, true).map_err(at)?;
            self.check_cap_add(&container.cap_add).map_err(at)?;
            self.check_memory(container.memory_max_mb).map_err(at)?;
            for alias in &container.aliases {
                check_name("alias", alias).map_err(at)?;
            }
            for mount in &container.mounts {
                check_name("volume", &mount.volume).map_err(at)?;
            }
            for port in &container.ports {
                self.check_host_port(port.host_port).map_err(at)?;
                if port.container_port == 0 {
                    return Err(at(Violation("container port 0".into())));
                }
                if !host_ports.insert(port.host_port) {
                    return Err(at(Violation(format!(
                        "host port {} is bound twice",
                        port.host_port
                    ))));
                }
            }
        }
        Ok(())
    }
}

/// Podman object names: `[a-z0-9][a-z0-9-]{0,62}`.
pub fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn check_name(kind: &str, name: &str) -> Result<(), Violation> {
    if valid_name(name) {
        Ok(())
    } else {
        deny(format!("invalid {kind} name {name:?}"))
    }
}

pub fn normalize_cap(cap: &str) -> String {
    let upper = cap.trim().to_ascii_uppercase();
    upper.strip_prefix("CAP_").unwrap_or(&upper).to_string()
}

/// Fully qualifies an image reference the way podman resolves Docker Hub short names:
/// `postgres:17` → `docker.io/library/postgres:17`, `bitnami/redis` → `docker.io/bitnami/redis`.
pub fn normalize_image(image: &str) -> Result<String, Violation> {
    if image.is_empty()
        || image.len() > 512
        || image
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '%' || c == '$')
        || image.contains("://")
    {
        return deny(format!("invalid image reference {image:?}"));
    }
    let (first, rest) = match image.split_once('/') {
        Some((first, rest)) => (first, Some(rest)),
        None => (image, None),
    };
    let is_registry =
        rest.is_some() && (first == "localhost" || first.contains('.') || first.contains(':'));
    let normalized = match (is_registry, rest) {
        (true, Some(rest)) => {
            let registry = match first {
                "index.docker.io" | "registry-1.docker.io" => "docker.io",
                other => other,
            };
            if registry == "docker.io" && !rest.contains('/') {
                format!("docker.io/library/{rest}")
            } else {
                format!("{registry}/{rest}")
            }
        }
        (true, None) => unreachable!("a registry is followed by a path"),
        (false, Some(_)) => format!("docker.io/{image}"),
        (false, None) => format!("docker.io/library/{image}"),
    };
    if normalized
        .split('/')
        .any(|part| part.is_empty() || part == "..")
    {
        return deny(format!("invalid image reference {image:?}"));
    }
    Ok(normalized)
}

#[cfg(test)]
pub fn test_policy() -> Policy {
    Policy {
        version: 1,
        allowed_registries: vec![
            "docker.io".into(),
            "ghcr.io".into(),
            "localhost/clify".into(),
        ],
        allowed_cap_add: vec!["NET_BIND_SERVICE".into(), "CHOWN".into()],
        max_container_memory_mb: 2048,
        build_memory_max_mb: 2048,
        host_port_range: (20000, 29999),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::fixture_group;

    #[test]
    fn parses_validates_and_hashes() {
        let text = br#"
version = 1
allowed_registries = ["docker.io", "ghcr.io", "localhost/clify"]
allowed_cap_add = ["NET_BIND_SERVICE"]
max_container_memory_mb = 2048
build_memory_max_mb = 2048
host_port_range = [20000, 29999]
"#;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.toml");
        std::fs::write(&path, text).unwrap();
        let (policy, hash) = Policy::load(&path).unwrap();
        assert_eq!(policy.host_port_range, (20000, 29999));
        assert_eq!(hash, hex::encode(Sha256::digest(text)));

        assert!(Policy::parse(b"version = 1\nextra = 1").is_err());
        let mut bad = test_policy();
        bad.host_port_range = (80, 90);
        assert!(bad.validate().is_err());
        bad = test_policy();
        bad.version = 2;
        assert!(bad.validate().is_err());
    }

    #[test]
    fn normalizes_short_names() {
        let n = |s| normalize_image(s).unwrap();
        assert_eq!(n("postgres:17"), "docker.io/library/postgres:17");
        assert_eq!(n("bitnami/redis:7"), "docker.io/bitnami/redis:7");
        assert_eq!(n("docker.io/redis"), "docker.io/library/redis");
        assert_eq!(
            n("index.docker.io/library/redis"),
            "docker.io/library/redis"
        );
        assert_eq!(n("ghcr.io/a/b@sha256:abc"), "ghcr.io/a/b@sha256:abc");
        assert_eq!(n("registry:5000/x"), "registry:5000/x");
        assert!(normalize_image("").is_err());
        assert!(normalize_image("a b").is_err());
        assert_eq!(n("ghcr.io"), "docker.io/library/ghcr.io");
        assert!(normalize_image("ghcr.io/").is_err());
    }

    #[test]
    fn registries() {
        let p = test_policy();
        assert!(p.check_image("postgres:17", false).is_ok());
        assert!(p.check_image("ghcr.io/org/app:1", false).is_ok());
        assert!(p.check_image("quay.io/org/app:1", false).is_err());
        // Prefix match is per path segment.
        assert!(p.check_image("ghcr.io.evil.com/x", false).is_err());
        assert!(p.check_image("localhost/clify/api:abc", true).is_ok());
        assert!(p.check_image("localhost/clify/api:abc", false).is_err());
        assert!(p.check_image("localhost/other/api:abc", true).is_err());
    }

    #[test]
    fn caps_memory_ports_names() {
        let p = test_policy();
        assert!(
            p.check_cap_add(&["net_bind_service".into(), "CAP_CHOWN".into()])
                .is_ok()
        );
        assert!(p.check_cap_add(&["SYS_ADMIN".into()]).is_err());
        assert!(p.check_cap_add(&["ALL".into()]).is_err());
        assert!(p.check_memory(2048).is_ok());
        assert!(p.check_memory(2049).is_err());
        assert!(p.check_memory(0).is_err());
        assert!(p.check_host_port(20000).is_ok());
        assert!(p.check_host_port(29999).is_ok());
        assert!(p.check_host_port(19999).is_err());
        assert!(p.check_host_port(30000).is_err());
        assert!(valid_name("api-production"));
        assert!(!valid_name("-api"));
        assert!(!valid_name("Api"));
        assert!(!valid_name("a/b"));
        assert!(!valid_name(&"a".repeat(64)));
    }

    #[test]
    fn checks_groups() {
        let p = test_policy();
        let group = fixture_group("server.command.deploy.json");
        assert!(p.check_group(&group).is_ok());
        assert!(
            p.check_group(&fixture_group("server.command.deploy-db.json"))
                .is_ok()
        );

        let mut g = group.clone();
        g.containers[0].memory_max_mb = 4096;
        assert!(p.check_group(&g).unwrap_err().0.contains("exceeds"));
        let mut g = group.clone();
        g.containers[0].ports[0].host_port = 8080;
        assert!(p.check_group(&g).is_err());
        let mut g = group.clone();
        g.containers[0].mounts[0].volume = "/etc".into();
        assert!(p.check_group(&g).is_err());
        let mut g = group.clone();
        g.containers.push(g.containers[0].clone());
        assert!(p.check_group(&g).is_err());
        let mut g = group;
        g.containers[0].image = "quay.io/x/y".into();
        assert!(p.check_group(&g).is_err());
    }
}
