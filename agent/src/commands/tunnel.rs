//! Run cloudflared as the Quadlet container `clify-cloudflared` with the given token.

use std::time::Duration;

use sha2::{Digest, Sha256};

use super::common::{fail, log_tail};
use super::{Ctx, Outcome};
use crate::fsutil::{write_atomic, write_if_changed};
use crate::podman::Exec;
use crate::protocol::{ErrorCode, ResultData, TunnelCommand};
use crate::quadlet::{TUNNEL_NAME, TUNNEL_SECRET, render_tunnel};

pub async fn run(command: &TunnelCommand, ctx: &Ctx) -> Outcome {
    let token = command.token.trim();
    if token.is_empty() || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Outcome::fail(ErrorCode::Invalid, "invalid tunnel token", Vec::new());
    }
    let log = ctx.log_file();
    let ex = Exec::from_ctx(ctx, &log);
    let service = format!("{TUNNEL_NAME}.service");

    // The secret's value cannot be read back, so a hash of the token tells whether it changed.
    let token_hash_file = ctx.paths.data_dir.join("tunnel-token.sha256");
    let token_hash = hex::encode(Sha256::digest(token.as_bytes()));
    let token_changed =
        std::fs::read_to_string(&token_hash_file).ok().as_deref() != Some(token_hash.as_str());
    if token_changed && let Err(e) = ex.secret_create(TUNNEL_SECRET, token).await {
        return Outcome::from(e);
    }

    let unit = render_tunnel();
    let unit_changed = match write_if_changed(
        &ctx.paths.quadlet_dir.join(&unit.name),
        unit.content.as_bytes(),
        0o644,
    ) {
        Ok(changed) => changed,
        Err(e) => return fail(ctx, ErrorCode::Failed, format!("writing unit: {e}")),
    };
    if unit_changed && let Err(e) = ex.daemon_reload().await {
        return Outcome::from(e);
    }
    let active = ex
        .show_units(std::slice::from_ref(&service))
        .await
        .get(&service)
        .is_some_and(|u| u.active_state == "active");
    if (token_changed || unit_changed || !active)
        && let Err(e) = ex.systemctl(&["restart", "--no-block", &service]).await
    {
        return Outcome::from(e);
    }
    if let Err(e) = write_atomic(&token_hash_file, token_hash.as_bytes(), 0o600) {
        return fail(ctx, ErrorCode::Failed, format!("writing token hash: {e}"));
    }

    loop {
        let units = ex.show_units(std::slice::from_ref(&service)).await;
        match units.get(&service).map(|u| u.active_state.as_str()) {
            Some("active") => return Outcome::ok(ResultData::None {}, log_tail(ctx)),
            Some("failed") => {
                let _ = std::fs::remove_file(&token_hash_file);
                return fail(ctx, ErrorCode::Failed, "cloudflared failed to start");
            }
            _ => {}
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = ctx.cancel.cancelled() => return fail(ctx, ErrorCode::Cancelled, "cancelled"),
            _ = tokio::time::sleep_until(ctx.deadline) => {
                return fail(ctx, ErrorCode::Timeout, "timed out waiting for cloudflared");
            }
        }
    }
}
