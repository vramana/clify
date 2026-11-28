//! Test helpers.

use std::path::PathBuf;

use crate::protocol::{Command, Group, ServerFrame};

pub fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../packages/protocol/fixtures")
        .join(name)
}

/// The group of a `server.command.deploy*.json` fixture.
pub fn fixture_group(name: &str) -> Group {
    let text = std::fs::read_to_string(fixture_path(name)).unwrap();
    match serde_json::from_str::<ServerFrame>(&text).unwrap() {
        ServerFrame::Command { command, .. } => match *command {
            Command::Deploy(d) => d.group,
            other => panic!("{name} is a {} command", other.tag()),
        },
        _ => panic!("{name} is not a command"),
    }
}

/// Compares with `agent/testdata/<name>`; `UPDATE_GOLDEN=1` rewrites the file instead.
pub fn assert_golden(name: &str, actual: &str) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("testdata")
        .join(name);
    if std::env::var_os("UPDATE_GOLDEN").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, actual).unwrap();
        return;
    }
    let expected = std::fs::read_to_string(&path)
        .unwrap_or_else(|_| panic!("missing {}; run with UPDATE_GOLDEN=1", path.display()));
    assert_eq!(actual, expected, "{name} differs from the golden file");
}
