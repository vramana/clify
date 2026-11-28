//! Safe extraction of GitHub source tarballs and path checks inside the extracted tree.

use std::fs::File;
use std::io::BufReader;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, bail};
use tar::EntryType;

/// Decompressed size limit, against gzip bombs.
pub const MAX_EXTRACTED_BYTES: u64 = 16 * 1024 * 1024 * 1024;

/// Normal components of a relative path. Rejects absolute paths and `..`.
pub fn safe_relative(path: &Path) -> anyhow::Result<PathBuf> {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir => bail!("path {} contains ..", path.display()),
            Component::RootDir | Component::Prefix(_) => {
                bail!("path {} is absolute", path.display())
            }
        }
    }
    Ok(out)
}

/// Whether a symlink at `link` (relative to the tree root) pointing to `target` stays inside
/// the tree, judged lexically.
pub fn symlink_stays_inside(link: &Path, target: &Path) -> bool {
    if target.has_root() {
        return false;
    }
    let mut depth: usize = link.components().count().saturating_sub(1);
    for component in target.components() {
        match component {
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::ParentDir => match depth.checked_sub(1) {
                Some(d) => depth = d,
                None => return false,
            },
            Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    true
}

/// Extracts a gzip tarball into `dest` (which must exist and be empty) and returns the
/// source root: the single top-level directory GitHub adds (`owner-repo-sha/`).
pub fn extract_tarball(archive: &Path, dest: &Path) -> anyhow::Result<PathBuf> {
    let file = File::open(archive).with_context(|| format!("open {}", archive.display()))?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(BufReader::new(file)));
    tar.set_preserve_permissions(false);
    tar.set_preserve_ownerships(false);
    tar.set_unpack_xattrs(false);
    tar.set_overwrite(true);
    tar.set_mask(0o022);

    let mut top: Option<PathBuf> = None;
    let mut total: u64 = 0;
    for entry in tar.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        match kind {
            EntryType::XGlobalHeader | EntryType::XHeader | EntryType::GNULongName => continue,
            EntryType::Regular
            | EntryType::Continuous
            | EntryType::Directory
            | EntryType::Symlink
            | EntryType::Link => {}
            // Devices, fifos and anything exotic have no place in a source tree.
            _ => continue,
        }
        let raw = entry.path()?.into_owned();
        let rel = safe_relative(&raw)?;
        let mut parts = rel.components();
        let Some(first) = parts.next() else { continue };
        let first = PathBuf::from(first.as_os_str());
        let inner = parts.as_path().to_path_buf();
        match &top {
            None => top = Some(first.clone()),
            Some(t) if *t == first => {}
            Some(_) => bail!("archive has more than one top-level directory"),
        }
        if inner.as_os_str().is_empty() && kind != EntryType::Directory {
            bail!("archive has a top-level file {}", raw.display());
        }

        match kind {
            EntryType::Symlink => {
                let target = entry
                    .link_name()?
                    .context("symlink without target")?
                    .into_owned();
                if !symlink_stays_inside(&inner, &target) {
                    bail!(
                        "symlink {} points outside the source tree ({})",
                        raw.display(),
                        target.display()
                    );
                }
            }
            EntryType::Link => {
                let target = entry
                    .link_name()?
                    .context("hard link without target")?
                    .into_owned();
                let target = safe_relative(&target)?;
                if !target.starts_with(&first) {
                    bail!("hard link {} points outside the source tree", raw.display());
                }
            }
            _ => {}
        }

        total = total.saturating_add(entry.size());
        if total > MAX_EXTRACTED_BYTES {
            bail!("source tree is larger than {MAX_EXTRACTED_BYTES} bytes");
        }
        // unpack_in also refuses to write through a symlink that leaves `dest`.
        if !entry.unpack_in(dest)? {
            bail!("refused to extract {}", raw.display());
        }
    }

    let top = top.context("archive is empty")?;
    let root = dest.join(top);
    if !root.is_dir() {
        bail!("archive has no top-level directory");
    }
    check_symlinks(&root)?;
    Ok(root)
}

/// Resolves every symlink in the tree and fails if one leads outside it. Catches chains the
/// lexical check cannot see, like `a -> .` followed by `b -> a/../..`.
pub fn check_symlinks(root: &Path) -> anyhow::Result<()> {
    let canonical_root = root.canonicalize()?;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                if let Ok(resolved) = path.canonicalize()
                    && !resolved.starts_with(&canonical_root)
                {
                    bail!(
                        "symlink {} resolves outside the source tree",
                        path.strip_prefix(root).unwrap_or(&path).display()
                    );
                }
            } else if kind.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

/// Resolves `rel` (from the build command) inside `root`, following symlinks, and checks it
/// is a directory or a file as asked.
pub fn resolve_inside(root: &Path, rel: &str, want_dir: bool) -> anyhow::Result<PathBuf> {
    let clean = safe_relative(Path::new(rel))?;
    let canonical_root = root.canonicalize()?;
    let resolved = root
        .join(&clean)
        .canonicalize()
        .with_context(|| format!("{rel} does not exist in the repository"))?;
    if !resolved.starts_with(&canonical_root) {
        bail!("{rel} resolves outside the repository");
    }
    if want_dir && !resolved.is_dir() {
        bail!("{rel} is not a directory");
    }
    if !want_dir && !resolved.is_file() {
        bail!("{rel} is not a file");
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    enum E<'a> {
        Dir(&'a str),
        File(&'a str, &'a [u8]),
        Symlink(&'a str, &'a str),
        Hardlink(&'a str, &'a str),
    }

    /// Writes raw header names so tests can produce paths `tar::Builder` refuses.
    fn set_raw_name(header: &mut tar::Header, name: &str) {
        let old = header.as_old_mut();
        old.name = [0; 100];
        old.name[..name.len()].copy_from_slice(name.as_bytes());
    }

    fn set_raw_link(header: &mut tar::Header, link: &str) {
        let old = header.as_old_mut();
        old.linkname = [0; 100];
        old.linkname[..link.len()].copy_from_slice(link.as_bytes());
    }

    fn tarball(dir: &Path, entries: &[E<'_>]) -> PathBuf {
        let path = dir.join("src.tar.gz");
        let gz = GzEncoder::new(File::create(&path).unwrap(), Compression::fast());
        let mut b = tar::Builder::new(gz);
        for e in entries {
            let mut h = tar::Header::new_gnu();
            h.set_mode(0o755);
            let data: &[u8] = match e {
                E::Dir(name) => {
                    h.set_entry_type(EntryType::Directory);
                    set_raw_name(&mut h, name);
                    &[]
                }
                E::File(name, data) => {
                    h.set_entry_type(EntryType::Regular);
                    set_raw_name(&mut h, name);
                    data
                }
                E::Symlink(name, target) => {
                    h.set_entry_type(EntryType::Symlink);
                    set_raw_name(&mut h, name);
                    set_raw_link(&mut h, target);
                    &[]
                }
                E::Hardlink(name, target) => {
                    h.set_entry_type(EntryType::Link);
                    set_raw_name(&mut h, name);
                    set_raw_link(&mut h, target);
                    &[]
                }
            };
            h.set_size(data.len() as u64);
            h.set_cksum();
            b.append(&h, data).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap();
        path
    }

    fn extract(entries: &[E<'_>]) -> (tempfile::TempDir, anyhow::Result<PathBuf>) {
        let dir = tempfile::tempdir().unwrap();
        let archive = tarball(dir.path(), entries);
        let dest = dir.path().join("out");
        std::fs::create_dir(&dest).unwrap();
        let result = extract_tarball(&archive, &dest);
        (dir, result)
    }

    #[test]
    fn extracts_and_strips_top_directory() {
        let (_dir, root) = extract(&[
            E::Dir("acme-api-3f2c1a9/"),
            E::File("acme-api-3f2c1a9/Dockerfile", b"FROM scratch\n"),
            E::Dir("acme-api-3f2c1a9/app/"),
            E::File("acme-api-3f2c1a9/app/main.js", b"1"),
            E::Symlink("acme-api-3f2c1a9/app/link", "../Dockerfile"),
            E::Hardlink("acme-api-3f2c1a9/app/hard", "acme-api-3f2c1a9/app/main.js"),
        ]);
        let root = root.unwrap();
        assert!(root.ends_with("acme-api-3f2c1a9"));
        assert_eq!(
            std::fs::read(root.join("app/link")).unwrap(),
            b"FROM scratch\n"
        );
        assert_eq!(std::fs::read(root.join("app/hard")).unwrap(), b"1");
        assert!(resolve_inside(&root, "Dockerfile", false).is_ok());
        assert!(resolve_inside(&root, "./app", true).is_ok());
    }

    #[test]
    fn rejects_absolute_paths() {
        let (_dir, r) = extract(&[E::Dir("top/"), E::File("/etc/evil", b"x")]);
        assert!(r.is_err());
    }

    #[test]
    fn rejects_parent_components() {
        let (dir, r) = extract(&[E::Dir("top/"), E::File("top/../../evil", b"x")]);
        assert!(r.is_err());
        assert!(!dir.path().join("evil").exists());
    }

    #[test]
    fn rejects_symlink_escapes() {
        let (_d, r) = extract(&[E::Dir("top/"), E::Symlink("top/etc", "/etc")]);
        assert!(r.is_err());
        let (_d, r) = extract(&[E::Dir("top/"), E::Symlink("top/a/up", "../../..")]);
        assert!(r.is_err());
        let (_d, r) = extract(&[
            E::Dir("top/"),
            E::Symlink("top/here", "."),
            E::Symlink("top/out", "here/../../x"),
        ]);
        assert!(r.is_err());
    }

    #[test]
    fn rejects_writing_through_a_symlink() {
        let (dir, r) = extract(&[
            E::Dir("top/"),
            E::Symlink("top/here", "."),
            E::Symlink("top/esc", "here/.."),
            E::Symlink("top/far", "esc/.."),
            E::File("top/far/pwned", b"x"),
        ]);
        assert!(r.is_err());
        // `esc` resolves to the scratch directory and `far` above it; tar refuses the write.
        assert!(!dir.path().join("pwned").exists());
    }

    #[test]
    fn rejects_hard_links_outside() {
        let (_d, r) = extract(&[E::Dir("top/"), E::Hardlink("top/passwd", "/etc/passwd")]);
        assert!(r.is_err());
        let (_d, r) = extract(&[E::Dir("top/"), E::Hardlink("top/x", "other/file")]);
        assert!(r.is_err());
    }

    #[test]
    fn rejects_several_top_directories() {
        let (_d, r) = extract(&[E::Dir("a/"), E::Dir("b/")]);
        assert!(r.is_err());
    }

    #[test]
    fn lexical_symlink_check() {
        assert!(symlink_stays_inside(Path::new("a/b"), Path::new("../c")));
        assert!(symlink_stays_inside(Path::new("a"), Path::new("./b/../c")));
        assert!(!symlink_stays_inside(Path::new("a"), Path::new("..")));
        assert!(!symlink_stays_inside(
            Path::new("a/b"),
            Path::new("../../..")
        ));
        assert!(!symlink_stays_inside(Path::new("a"), Path::new("/x")));
    }

    #[test]
    fn path_validation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("svc")).unwrap();
        std::fs::write(root.join("svc/Dockerfile"), "FROM x").unwrap();
        std::os::unix::fs::symlink("/etc", root.join("etc")).unwrap();
        std::fs::write(dir.path().join("outside"), "x").unwrap();

        assert!(resolve_inside(&root, "svc/Dockerfile", false).is_ok());
        assert!(resolve_inside(&root, "svc", true).is_ok());
        assert!(resolve_inside(&root, ".", true).is_ok());
        assert!(resolve_inside(&root, "svc", false).is_err());
        assert!(resolve_inside(&root, "svc/Dockerfile", true).is_err());
        assert!(resolve_inside(&root, "../outside", false).is_err());
        assert!(resolve_inside(&root, "/etc/passwd", false).is_err());
        assert!(resolve_inside(&root, "etc/passwd", false).is_err());
        assert!(resolve_inside(&root, "missing", false).is_err());
        assert!(safe_relative(Path::new("a/./b")).unwrap() == Path::new("a/b"));
    }
}
