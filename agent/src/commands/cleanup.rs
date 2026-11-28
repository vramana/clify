//! Free disk: old local build images, dangling images, build cache and old command logs.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::common::log_tail;
use super::{Ctx, LOCAL_IMAGE_PREFIX, Outcome};
use crate::podman::{Exec, append_log, parse_images, stale_build_tags};
use crate::protocol::{CleanupCommand, ResultData};

const LOG_MAX_AGE: Duration = Duration::from_secs(14 * 24 * 3600);

pub async fn run(command: &CleanupCommand, ctx: &Ctx) -> Outcome {
    let log = ctx.log_file();
    let ex = Exec::from_ctx(ctx, &log);

    let images = match ex.podman(&["images", "--format", "json"]).await {
        Ok(out) => parse_images(&out.stdout).unwrap_or_default(),
        Err(e) => return Outcome::from(e),
    };
    let keep = command.keep_images_per_group.max(1) as usize;
    for tag in stale_build_tags(&images, LOCAL_IMAGE_PREFIX, keep) {
        // Fails for images a container still uses, which is what we want.
        let _ = ex.podman(&["rmi", &tag]).await;
    }
    if let Err(e) = ex.podman(&["image", "prune", "--force"]).await {
        return Outcome::from(e);
    }
    // Not every podman version has a build cache command.
    let _ = ex.podman(&["builder", "prune", "--force"]).await;

    let old = old_logs(&ctx.paths.log_dir, SystemTime::now(), LOG_MAX_AGE);
    for path in &old {
        let _ = std::fs::remove_file(path);
    }
    append_log(&log, &format!("removed {} old command logs", old.len()));
    Outcome::ok(ResultData::None {}, log_tail(ctx))
}

pub fn old_logs(dir: &Path, now: SystemTime, max_age: Duration) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "log"))
        .filter(|e| {
            e.metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|m| now.duration_since(m).ok())
                .is_some_and(|age| age > max_age)
        })
        .map(|e| e.path())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_old_logs() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.log"), "x").unwrap();
        std::fs::write(dir.path().join("b.txt"), "x").unwrap();
        let later = SystemTime::now() + Duration::from_secs(15 * 24 * 3600);
        assert_eq!(
            old_logs(dir.path(), later, LOG_MAX_AGE),
            vec![dir.path().join("a.log")]
        );
        assert!(old_logs(dir.path(), SystemTime::now(), LOG_MAX_AGE).is_empty());
    }
}
