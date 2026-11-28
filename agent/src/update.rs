//! Release signature check, run by the root update timer with the currently installed binary:
//! `clify-agent verify-update <new binary> <signature file>`.

use std::path::Path;

use anyhow::{Context, bail};
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};

const PLACEHOLDER: &str = "UNSET-RELEASE-PUBLIC-KEY";

/// Ed25519 public key (base64 of the raw 32 bytes) that release binaries are signed with.
///
/// The release workflow sets `CLIFY_RELEASE_PUBLIC_KEY` at compile time, derived from the
/// `RELEASE_SIGNING_KEY` secret, so released binaries always carry the matching key.
/// Local builds keep the placeholder and refuse every update. The key pair is generated once
/// with OpenSSL 3 (see `docs/install.md`):
///
/// ```text
/// openssl genpkey -algorithm ed25519 -out release-signing.pem
/// openssl pkey -in release-signing.pem -pubout -outform DER | tail -c 32 | base64
/// ```
pub const RELEASE_PUBLIC_KEY: &str = match option_env!("CLIFY_RELEASE_PUBLIC_KEY") {
    Some(key) => key,
    None => PLACEHOLDER,
};

/// Verifies an Ed25519 signature over the file's bytes against the embedded release key.
pub fn verify(binary: &Path, signature: &Path) -> anyhow::Result<()> {
    let key = parse_public_key(RELEASE_PUBLIC_KEY)?;
    let message =
        std::fs::read(binary).with_context(|| format!("cannot read {}", binary.display()))?;
    let signature =
        std::fs::read(signature).with_context(|| format!("cannot read {}", signature.display()))?;
    verify_with(&key, &message, &signature)?;
    println!("signature ok");
    Ok(())
}

pub fn parse_public_key(encoded: &str) -> anyhow::Result<VerifyingKey> {
    if encoded == PLACEHOLDER {
        bail!("this build has no release public key; updates cannot be verified");
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .context("release public key is not base64")?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("release public key must be 32 bytes"))?;
    Ok(VerifyingKey::from_bytes(&bytes)?)
}

/// Accepts the raw 64-byte signature (as written by `openssl pkeyutl -sign -rawin`) or its
/// base64 encoding.
pub fn parse_signature(bytes: &[u8]) -> anyhow::Result<Signature> {
    let raw: Vec<u8> = if bytes.len() == 64 {
        bytes.to_vec()
    } else {
        let text = std::str::from_utf8(bytes).context("signature is neither raw nor base64")?;
        base64::engine::general_purpose::STANDARD
            .decode(text.trim())
            .context("signature is neither raw nor base64")?
    };
    let raw: [u8; 64] = raw
        .try_into()
        .map_err(|_| anyhow::anyhow!("signature must be 64 bytes"))?;
    Ok(Signature::from_bytes(&raw))
}

pub fn verify_with(key: &VerifyingKey, message: &[u8], signature: &[u8]) -> anyhow::Result<()> {
    let signature = parse_signature(signature)?;
    key.verify_strict(message, &signature)
        .map_err(|_| anyhow::anyhow!("bad signature"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    #[test]
    fn accepts_raw_and_base64_signatures() {
        let key = key();
        let message = b"clify-agent binary bytes";
        let sig = key.sign(message).to_bytes();
        verify_with(&key.verifying_key(), message, &sig).unwrap();
        let b64 = base64::engine::general_purpose::STANDARD.encode(sig) + "\n";
        verify_with(&key.verifying_key(), message, b64.as_bytes()).unwrap();
    }

    #[test]
    fn rejects_tampering_and_wrong_keys() {
        let key = key();
        let sig = key.sign(b"original").to_bytes();
        assert!(verify_with(&key.verifying_key(), b"tampered", &sig).is_err());
        let other = SigningKey::from_bytes(&[9u8; 32]);
        assert!(verify_with(&other.verifying_key(), b"original", &sig).is_err());
        assert!(verify_with(&key.verifying_key(), b"original", &sig[..63]).is_err());
    }

    #[test]
    fn parses_public_keys() {
        let vk = key().verifying_key();
        let encoded = base64::engine::general_purpose::STANDARD.encode(vk.to_bytes());
        assert_eq!(parse_public_key(&encoded).unwrap(), vk);
        assert!(parse_public_key(PLACEHOLDER).is_err());
        assert!(parse_public_key("AAAA").is_err());
    }

    fn install_dir() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("install")
    }

    #[test]
    fn install_scripts_parse() {
        let mut checked = 0;
        for entry in std::fs::read_dir(install_dir()).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("sh") {
                continue;
            }
            let status = std::process::Command::new("sh")
                .arg("-n")
                .arg(&path)
                .status()
                .unwrap();
            assert!(status.success(), "{} has a syntax error", path.display());
            checked += 1;
        }
        assert_eq!(checked, 3);
    }

    #[test]
    fn default_policy_matches_the_struct() {
        let text = std::fs::read_to_string(install_dir().join("policy.default.toml")).unwrap();
        let policy: crate::policy::Policy = toml::from_str(&text).unwrap();
        assert_eq!(policy.version, 1);
        assert_eq!(policy.host_port_range, (20000, 29999));
        assert_eq!(policy.build_memory_max_mb, 1536);
        assert_eq!(policy.max_container_memory_mb, 8192);
        assert!(
            policy
                .allowed_registries
                .iter()
                .any(|r| r == "localhost/clify")
        );
        assert_eq!(policy.allowed_cap_add.len(), 13);
    }
}
