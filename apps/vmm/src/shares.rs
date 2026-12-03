//! Which host folders a VM may be given (space-runtime.md section 5).
//!
//! libkrun's virtio-fs does not stop a guest from reaching other directories
//! on the same file system through a share, so every share is judged by its
//! real path, after symbolic links are resolved, and only what was granted is
//! shared.

use crate::{Protected, Share, ShareKind};
use std::path::{Path, PathBuf};

/// Folders that are never shared themselves (their children may be).
const SYSTEM_EXACT: &[&str] = &[
    "/",
    "/Users",
    "/home",
    "/Volumes",
    "/Library",
    "/Applications",
    "/private",
    "/var",
    "/tmp",
    "/mnt",
    "/media",
    "/opt",
    "/srv",
    "/usr",
    "/usr/local",
];
/// Folders whose whole tree is never shared.
const SYSTEM_TREES: &[&str] = &[
    "/System",
    "/bin",
    "/sbin",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/etc",
    "/lib",
    "/lib32",
    "/lib64",
    "/run",
    "/root",
    "/private/etc",
    "/private/var/db",
    "/private/var/root",
    "/Library/Keychains",
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/libexec",
    "/usr/share",
];

#[derive(Debug, PartialEq, Eq)]
pub struct Refusal(pub String);

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Returns the real path to hand to libkrun, or why the share is refused.
pub fn check_share(share: &Share, _protected: &Protected) -> Result<PathBuf, Refusal> {
    let tag = &share.tag;
    let real = std::fs::canonicalize(&share.path).map_err(|e| {
        Refusal(format!(
            "The folder {} for share {tag:?} cannot be used: {e}. Check that it exists and TurnPanel may read it.",
            share.path.display()
        ))
    })?;
    if !real.is_dir() {
        return Err(Refusal(format!(
            "The share {tag:?} points at {}, which is not a folder.",
            real.display()
        )));
    }

    if share.kind == ShareKind::Space {
        let Some(expected) = &share.expected_path else {
            return Err(Refusal(format!(
                "The space folder share {tag:?} has no expectedPath, so it cannot be checked."
            )));
        };
        let expected = canonical_or_given(expected);
        if real != expected {
            return Err(Refusal(format!(
                "The space folder {} resolves to {}, not {}. A link inside the space's data would expose another folder, so it was refused.",
                share.path.display(),
                real.display(),
                expected.display()
            )));
        }
        return Ok(real);
    }

    if let Some(why) = refused_by_system_rules(&real) {
        return Err(Refusal(format!(
            "The folder {} (share {tag:?}) cannot be shared: {why}.",
            real.display()
        )));
    }
    // The home folder, TurnPanel's data folder and the folders around them are an organization admin's to share
    // after confirming the risk (decided 2026-10-31); the server decides that before it writes the share here.
    Ok(real)
}

fn refused_by_system_rules(real: &Path) -> Option<String> {
    if real == Path::new("/") {
        return Some("it is the root of the file system".into());
    }
    for p in SYSTEM_EXACT {
        if real == canonical_or_given(Path::new(p)) {
            return Some(format!("{p} is a system folder"));
        }
    }
    for p in SYSTEM_TREES {
        if real.starts_with(canonical_or_given(Path::new(p))) {
            return Some(format!("it is inside {p}, a system folder"));
        }
    }
    None
}

fn canonical_or_given(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Tmp {
            let p = std::env::temp_dir().join(format!("tpvmm-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            Tmp(fs::canonicalize(&p).unwrap())
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn granted(path: &Path) -> Share {
        Share {
            tag: "docs".into(),
            path: path.into(),
            kind: ShareKind::Granted,
            read_only: false,
            expected_path: None,
        }
    }
    fn protected(tmp: &Tmp) -> Protected {
        Protected {
            data_dir: tmp.dir("data"),
            home: Some(tmp.dir("home")),
        }
    }

    #[test]
    fn allows_a_folder_inside_home() {
        let t = Tmp::new("ok");
        let p = protected(&t);
        let f = t.dir("home/projects/site");
        assert_eq!(check_share(&granted(&f), &p).unwrap(), f);
    }

    #[test]
    fn refuses_the_root_and_system_folders() {
        let t = Tmp::new("refuse");
        let p = protected(&t);
        let e = |path: &Path| check_share(&granted(path), &p).unwrap_err().0;
        assert!(e(Path::new("/")).contains("root of the file system"));
        // /System exists only on macOS; elsewhere it is refused for not existing, before this rule.
        if Path::new("/System").exists() {
            assert!(e(Path::new("/System")).contains("system folder"));
        }
        assert!(e(Path::new("/etc")).contains("system folder"));
    }

    #[test]
    fn leaves_the_home_and_data_folders_to_the_server() {
        let t = Tmp::new("risky");
        let p = protected(&t);
        // The server shares these only after an organization admin confirmed the risk.
        assert!(check_share(&granted(&t.dir("home")), &p).is_ok());
        assert!(check_share(&granted(&t.dir("data")), &p).is_ok());
        assert!(check_share(&granted(&t.dir("data/spaces/spc_1/folder")), &p).is_ok());
    }

    #[test]
    fn follows_symlinks_before_judging() {
        let t = Tmp::new("link");
        let p = protected(&t);
        let link = t.dir("home/projects").join("innocent");
        std::os::unix::fs::symlink("/etc", &link).unwrap();
        assert!(
            check_share(&granted(&link), &p)
                .unwrap_err()
                .0
                .contains("system folder")
        );
    }

    #[test]
    fn space_folder_must_resolve_to_the_expected_path() {
        let t = Tmp::new("space");
        let p = protected(&t);
        let folder = t.dir("data/spaces/spc_1/folder");
        let share = Share {
            tag: "space".into(),
            path: folder.clone(),
            kind: ShareKind::Space,
            read_only: false,
            expected_path: Some(folder.clone()),
        };
        assert_eq!(check_share(&share, &p).unwrap(), folder);

        // The folder was swapped for a link to somewhere else.
        let swapped = t.dir("data/spaces/spc_2");
        let link = swapped.join("folder");
        std::os::unix::fs::symlink(t.dir("home/secrets"), &link).unwrap();
        let bad = Share {
            path: link,
            expected_path: Some(swapped.join("folder-real")),
            ..share
        };
        assert!(check_share(&bad, &p).unwrap_err().0.contains("resolves to"));
    }

    #[test]
    fn refuses_a_file_and_a_missing_path() {
        let t = Tmp::new("kinds");
        let p = protected(&t);
        let file = t.0.join("home/a.txt");
        fs::write(&file, "x").unwrap();
        assert!(
            check_share(&granted(&file), &p)
                .unwrap_err()
                .0
                .contains("not a folder")
        );
        assert!(
            check_share(&granted(&t.0.join("home/missing")), &p)
                .unwrap_err()
                .0
                .contains("cannot be used")
        );
    }
}
