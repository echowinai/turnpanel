use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Command,
};

// The desktop launcher can add AppImage libraries to the loader search path. The server
// and its helpers have their own dependencies and must not map the desktop mount.
pub fn configure_child(command: &mut Command) -> Result<(), env::JoinPathsError> {
    if let (Some(appdir), Some(libraries)) = (env::var_os("APPDIR"), env::var_os("LD_LIBRARY_PATH"))
    {
        let host_paths = env::split_paths(&libraries).filter(|path| !path.starts_with(&appdir));
        let host_libraries = env::join_paths(host_paths)?;
        if host_libraries.is_empty() {
            command.env_remove("LD_LIBRARY_PATH");
        } else {
            command.env("LD_LIBRARY_PATH", host_libraries);
        }
    }
    Ok(())
}

// Detached space helpers can outlive the shell and its AppImage mount. Keep each build's
// resources together on disk so helpers can still page in executables and load sibling libraries.
pub fn stage(source: &Path, runtime_dir: &Path) -> io::Result<PathBuf> {
    let id = fs::read_to_string(source.join("appimage-build-id"))?;
    let id = id.trim();
    if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid AppImage build ID",
        ));
    }
    let installed = runtime_dir.join(id);
    if installed.is_dir() {
        return Ok(installed);
    }

    fs::create_dir_all(runtime_dir)?;
    let staging = tempfile::Builder::new()
        .prefix(".staging-")
        .tempdir_in(runtime_dir)?;
    copy_resources(source, staging.path())?;
    // Publish only a complete tree. If another launch won the race, reuse its copy.
    match fs::rename(staging.path(), &installed) {
        Ok(()) => Ok(installed),
        Err(_) if installed.is_dir() => Ok(installed),
        Err(error) => Err(error),
    }
}

fn copy_resources(source: &Path, destination: &Path) -> io::Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            fs::create_dir(&target)?;
            copy_resources(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), &target)?;
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Unexpected bundled resource: {}", entry.path().display()),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn stages_complete_builds_and_keeps_previous_executables_available() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("resources");
        let runtime_dir = temp.path().join("appimage-runtime");
        fs::create_dir_all(source.join("bin"))?;
        let marker = source.join("appimage-build-id");
        fs::write(&marker, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n")?;
        let helper = source.join("bin/helper");
        fs::write(&helper, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o755))?;

        // A failed copy must leave no published runtime, so a retry can copy the complete tree.
        let link = source.join("unexpected-link");
        symlink("bin/helper", &link)?;
        assert!(stage(&source, &runtime_dir).is_err());
        assert_eq!(fs::read_dir(&runtime_dir)?.count(), 0);
        fs::remove_file(link)?;

        let first = stage(&source, &runtime_dir)?;
        assert_eq!(stage(&source, &runtime_dir)?, first);
        fs::write(&marker, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n")?;
        let second = stage(&source, &runtime_dir)?;
        assert_ne!(first, second);
        fs::remove_dir_all(source)?;

        for build in [first, second] {
            assert!(Command::new(build.join("bin/helper")).status()?.success());
        }
        Ok(())
    }
}
