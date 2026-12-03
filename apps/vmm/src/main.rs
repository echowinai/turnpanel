//! turnpanel-vmm: runs one space's microVM with libkrun and exits when the VM
//! powers off (docs/specs/space-runtime.md section 2).
//!
//! Usage:
//!   turnpanel-vmm <config.json>          start the VM; does not return until it stops
//!   turnpanel-vmm --check <config.json>  validate the config and the shares, start nothing
//!   turnpanel-vmm --probe                report whether libkrun and the hypervisor are usable, and its GPU support
//!   turnpanel-vmm --version
//!
//! Exit codes: 0 the VM powered off, 2 bad usage or configuration, 3 a share was refused,
//! 4 libkrun refused the setup. When the guest program ends libkrun itself calls exit() with
//! its status.
//!
//! The guest's boot token comes from the environment variable TP_VMM_GUEST_TOKEN, is handed to
//! the guest program as TP_GUEST_TOKEN, and is removed from this process's environment first.
//! It never goes in the config file or on a command line.

mod krun;

use std::process::ExitCode;
use turnpanel_vmm::shares::check_share;
use turnpanel_vmm::{Config, Network, parse_mac};

const TOKEN_VAR: &str = "TP_VMM_GUEST_TOKEN";

/// Makes sure dyld can find libkrunfw, by starting this program again with the folder in
/// DYLD_FALLBACK_LIBRARY_PATH when it is not already there. Only the system's dynamic loader
/// reads that variable, so nothing else is affected.
fn ensure_libkrunfw_findable() {
    if !cfg!(target_os = "macos") || std::env::var_os("TP_VMM_REEXEC").is_some() {
        return;
    }
    let Some(dir) = krun::find_libkrunfw_dir() else {
        return;
    };
    let key = "DYLD_FALLBACK_LIBRARY_PATH";
    let current = std::env::var(key).unwrap_or_default();
    // dyld's own default when the variable is unset.
    let base = if current.is_empty() {
        "/usr/local/lib:/usr/lib".to_string()
    } else {
        current
    };
    use std::os::unix::process::CommandExt;
    let err = std::process::Command::new(
        std::env::current_exe().unwrap_or_else(|_| "turnpanel-vmm".into()),
    )
    .args(std::env::args_os().skip(1))
    .env(key, format!("{}:{base}", dir.display()))
    .env("TP_VMM_REEXEC", "1")
    .exec();
    eprintln!("turnpanel-vmm: could not restart with the library path set: {err}.");
}

fn main() -> ExitCode {
    ensure_libkrunfw_findable();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["--version"] => {
            println!("turnpanel-vmm {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        ["--probe"] => krun::probe(),
        ["--check", path] => match load(path).and_then(|c| validate(&c).map(|_| c)) {
            Ok(_) => ExitCode::SUCCESS,
            Err((code, msg)) => fail(code, &msg),
        },
        [path] if !path.starts_with('-') => {
            let cfg = match load(path).and_then(|c| validate(&c).map(|shares| (c, shares))) {
                Ok(v) => v,
                Err((code, msg)) => return fail(code, &msg),
            };
            let token = std::env::var(TOKEN_VAR).ok();
            // SAFETY: still single-threaded here; nothing else reads the environment concurrently.
            unsafe { std::env::remove_var(TOKEN_VAR) };
            match krun::run(&cfg.0, &cfg.1, token.as_deref()) {
                Ok(never) => match never {},
                Err(msg) => fail(4, &msg),
            }
        }
        _ => fail(
            2,
            "Usage: turnpanel-vmm <config.json> | --check <config.json> | --probe | --version",
        ),
    }
}

fn fail(code: u8, msg: &str) -> ExitCode {
    eprintln!("turnpanel-vmm: {msg}");
    ExitCode::from(code)
}

fn load(path: &str) -> Result<Config, (u8, String)> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| (2, format!("Cannot read the VM configuration {path}: {e}.")))?;
    Config::parse(&text).map_err(|m| (2, m))
}

/// Checks everything that does not need the hypervisor and returns each share's real path.
fn validate(cfg: &Config) -> Result<Vec<std::path::PathBuf>, (u8, String)> {
    for d in &cfg.disks {
        if !d.path.is_file() {
            return Err((
                2,
                format!(
                    "The disk image {} ({}) does not exist.",
                    d.path.display(),
                    d.id
                ),
            ));
        }
    }
    if let Some(root) = &cfg.root_disk {
        // Disks appear in the guest in order as /dev/vda, /dev/vdb, ...; the root must be one of them.
        let known: Vec<String> = (0..cfg.disks.len())
            .map(|i| format!("/dev/vd{}", (b'a' + i as u8) as char))
            .collect();
        let base = root.device.trim_end_matches(|c: char| c.is_ascii_digit());
        if !known.iter().any(|k| k == base) {
            return Err((
                2,
                format!(
                    "rootDisk.device {} is not one of the attached disks ({}).",
                    root.device,
                    known.join(", ")
                ),
            ));
        }
    }
    if let Some(dir) = &cfg.root_dir
        && !dir.is_dir()
    {
        return Err((
            2,
            format!("The root folder {} does not exist.", dir.display()),
        ));
    }
    if let Network::Gvproxy { mac, .. } = &cfg.network {
        parse_mac(mac).map_err(|m| (2, m))?;
    }
    cfg.shares
        .iter()
        .map(|s| check_share(s, &cfg.protected).map_err(|r| (3, r.to_string())))
        .collect()
}
