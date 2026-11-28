//! Release signature check, run by the root update timer with the currently installed binary:
//! `clify-agent verify-update <new binary> <signature file>`.

use std::path::Path;

/// Verifies an Ed25519 signature over the file's bytes against the embedded release key.
pub fn verify(_binary: &Path, _signature: &Path) -> anyhow::Result<()> {
    anyhow::bail!("verify-update is not implemented yet")
}
