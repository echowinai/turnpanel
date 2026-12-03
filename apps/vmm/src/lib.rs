//! The configuration `turnpanel-vmm` reads, and the checks it makes before a
//! VM starts (docs/specs/space-runtime.md sections 2 and 5).

pub mod shares;

use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub vcpus: u8,
    #[serde(rename = "memoryMiB")]
    pub memory_mib: u32,
    /// Block devices in the order the guest sees them: `/dev/vda`, `/dev/vdb`, ...
    #[serde(default)]
    pub disks: Vec<Disk>,
    /// A block device to use as the root file system (the base image).
    pub root_disk: Option<RootDisk>,
    /// A host folder used as the root through virtio-fs. The image build
    /// boots a bare Alpine folder this way to build the real image in.
    pub root_dir: Option<PathBuf>,
    #[serde(default)]
    pub shares: Vec<Share>,
    pub vsock: Option<Vsock>,
    #[serde(default)]
    pub network: Network,
    /// A virtio-gpu device that gives the guest the host's GPU through Vulkan (Venus).
    pub gpu: Option<Gpu>,
    pub exec: Exec,
    /// Environment of the program in the guest. The boot token is not here:
    /// it is read from the VMM's own environment so it never touches a disk.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Where the guest console (kernel and tp-guest logs) is written.
    pub console_output: Option<PathBuf>,
    /// libkrun log level, 0 (off) to 5 (trace). Default 1.
    pub log_level: Option<u32>,
    /// Paths a share must never expose.
    pub protected: Protected,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Disk {
    pub id: String,
    pub path: PathBuf,
    #[serde(default)]
    pub read_only: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootDisk {
    /// For example `/dev/vda`; must be one of `disks`.
    pub device: String,
    #[serde(default = "default_fstype")]
    pub fstype: String,
    pub options: Option<String>,
}

fn default_fstype() -> String {
    "ext4".into()
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ShareKind {
    /// The space folder: its real path must be exactly `expected_path`.
    Space,
    /// A folder an admin granted.
    Granted,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Share {
    pub tag: String,
    pub path: PathBuf,
    pub kind: ShareKind,
    #[serde(default)]
    pub read_only: bool,
    /// For `space` shares: the only real path the share may resolve to.
    pub expected_path: Option<PathBuf>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Vsock {
    pub port: u32,
    /// The Unix socket on the host. libkrun connects to it when the guest
    /// dials the port, so the server listens there.
    pub socket: PathBuf,
}

#[derive(Debug, Deserialize, Default)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub enum Network {
    /// No network device and no TSI: the VM has no network at all.
    #[default]
    None,
    /// A virtio-net card behind gvproxy's vfkit socket (vm-networking.md section 1).
    Gvproxy { socket: PathBuf, mac: String },
    /// libkrun's transparent socket impersonation. Only the image build uses
    /// it, because it needs no helper process; spaces never do.
    Tsi,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Gpu {
    /// The host window the guest sees as video memory. It is mapped as the guest uses it,
    /// so a large window costs nothing until then.
    #[serde(rename = "vramMiB")]
    pub vram_mib: u64,
}

/// Guest memory and the GPU window together must fit in the guest's address space: 64 GiB
/// on Apple silicon (36-bit IPA), less 2 GiB for the start address and rounding (as krunkit).
pub const MAX_MEMORY_AND_VRAM_MIB: u64 = 63488;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Exec {
    /// Path inside the guest root.
    pub path: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub workdir: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Protected {
    /// TurnPanel's data folder.
    pub data_dir: PathBuf,
    /// The user's home folder. Defaults to `$HOME`.
    pub home: Option<PathBuf>,
}

/// The longest Unix socket path accepted (macOS allows 103 plus the terminator).
pub const MAX_SOCKET_PATH: usize = 100;

impl Config {
    pub fn parse(text: &str) -> Result<Config, String> {
        let cfg: Config = serde_json::from_str(text)
            .map_err(|e| format!("The VM configuration is not valid: {e}."))?;
        if cfg.vcpus == 0 {
            return Err("vcpus must be at least 1.".into());
        }
        if cfg.memory_mib < 128 {
            return Err("memoryMiB must be at least 128.".into());
        }
        if let Some(gpu) = &cfg.gpu {
            if gpu.vram_mib == 0 {
                return Err("gpu.vramMiB must be at least 1.".into());
            }
            if u64::from(cfg.memory_mib) + gpu.vram_mib > MAX_MEMORY_AND_VRAM_MIB {
                return Err(format!(
                    "memoryMiB and gpu.vramMiB together must be at most {MAX_MEMORY_AND_VRAM_MIB}."
                ));
            }
        }
        match (&cfg.root_disk, &cfg.root_dir) {
            (Some(_), Some(_)) => return Err("Set rootDisk or rootDir, not both.".into()),
            (None, None) => {
                return Err(
                    "Set rootDisk (a disk image) or rootDir (a folder) for the root.".into(),
                );
            }
            _ => {}
        }
        // A Unix socket path must fit in sockaddr_un (104 bytes on macOS, 108 on Linux); libkrun
        // aborts the whole process with ENAMETOOLONG otherwise, so say so up front.
        let mut socket_paths: Vec<&std::path::Path> = Vec::new();
        if let Some(v) = &cfg.vsock {
            socket_paths.push(&v.socket);
        }
        if let Network::Gvproxy { socket, .. } = &cfg.network {
            socket_paths.push(socket);
        }
        for p in socket_paths {
            if p.as_os_str().len() > MAX_SOCKET_PATH {
                return Err(format!(
                    "The socket path {} is {} bytes; a Unix socket path can be at most {MAX_SOCKET_PATH}. Use a shorter folder.",
                    p.display(),
                    p.as_os_str().len()
                ));
            }
        }
        let mut tags = std::collections::BTreeSet::new();
        for s in &cfg.shares {
            if !tags.insert(s.tag.as_str()) {
                return Err(format!("The share tag {:?} is used twice.", s.tag));
            }
            if s.tag.is_empty() || s.tag.len() > 36 {
                return Err(format!(
                    "The share tag {:?} must be 1 to 36 characters.",
                    s.tag
                ));
            }
        }
        Ok(cfg)
    }
}

/// Parses a MAC address such as `5a:94:ef:e4:0c:ee`.
pub fn parse_mac(s: &str) -> Result<[u8; 6], String> {
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() != 6 {
        return Err(format!(
            "{s:?} is not a MAC address (expected six hex pairs separated by colons)."
        ));
    }
    let mut mac = [0u8; 6];
    for (i, p) in parts.iter().enumerate() {
        mac[i] = u8::from_str_radix(p, 16).map_err(|_| format!("{s:?} is not a MAC address."))?;
    }
    Ok(mac)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = r#"{
      "vcpus": 2, "memoryMiB": 1024,
      "rootDisk": {"device": "/dev/vda", "options": "ro"},
      "disks": [{"id": "base", "path": "/x/base.img", "readOnly": true}, {"id": "data", "path": "/x/data.img"}],
      "shares": [{"tag": "space", "path": "/x/folder", "kind": "space", "expectedPath": "/x/folder"}],
      "vsock": {"port": 1024, "socket": "/x/guest.sock"},
      "network": {"mode": "gvproxy", "socket": "/x/net.sock", "mac": "5a:94:ef:e4:0c:ee"},
      "exec": {"path": "/usr/lib/turnpanel/tp-guest", "args": ["-mode", "vm"]},
      "env": {"TP_GUEST_MODE": "vm"},
      "protected": {"dataDir": "/x"}
    }"#;

    #[test]
    fn parses_a_full_config() {
        let c = Config::parse(BASE).unwrap();
        assert_eq!(c.vcpus, 2);
        assert_eq!(c.disks.len(), 2);
        assert!(c.disks[0].read_only);
        assert_eq!(c.root_disk.unwrap().fstype, "ext4");
        assert!(matches!(c.network, Network::Gvproxy { .. }));
    }

    #[test]
    fn rejects_unknown_fields_and_bad_values() {
        assert!(Config::parse(&BASE.replace("\"vcpus\": 2", "\"vcpus\": 0")).is_err());
        assert!(Config::parse(&BASE.replace("\"memoryMiB\": 1024", "\"memoryMiB\": 64")).is_err());
        assert!(Config::parse(&BASE.replace("\"vcpus\"", "\"cpus\": 1, \"vcpus\"")).is_err());
        let both = BASE.replace("\"rootDisk\"", "\"rootDir\": \"/r\", \"rootDisk\"");
        assert!(Config::parse(&both).unwrap_err().contains("not both"));
    }

    #[test]
    fn parses_and_bounds_the_gpu() {
        let with = |gpu: &str| BASE.replace("\"exec\"", &format!("\"gpu\": {gpu}, \"exec\""));
        assert!(Config::parse(BASE).unwrap().gpu.is_none());
        assert_eq!(
            Config::parse(&with(r#"{"vramMiB": 8192}"#))
                .unwrap()
                .gpu
                .unwrap()
                .vram_mib,
            8192
        );
        assert!(Config::parse(&with(r#"{"vramMiB": 0}"#)).is_err());
        assert!(
            Config::parse(&with(r#"{"vramMiB": 62465}"#))
                .unwrap_err()
                .contains("together")
        );
    }

    #[test]
    fn rejects_duplicate_share_tags() {
        let dup = BASE.replace(
            "\"shares\": [",
            "\"shares\": [{\"tag\": \"space\", \"path\": \"/y\", \"kind\": \"granted\"},",
        );
        assert!(Config::parse(&dup).unwrap_err().contains("twice"));
    }

    #[test]
    fn rejects_socket_paths_that_are_too_long() {
        let long = format!("/{}/guest.sock", "x".repeat(100));
        let cfg = BASE.replace("/x/guest.sock", &long);
        assert!(Config::parse(&cfg).unwrap_err().contains("at most"));
    }

    #[test]
    fn parses_macs() {
        assert_eq!(
            parse_mac("5a:94:ef:e4:0c:ee").unwrap(),
            [0x5a, 0x94, 0xef, 0xe4, 0x0c, 0xee]
        );
        assert!(parse_mac("5a:94").is_err());
        assert!(parse_mac("zz:94:ef:e4:0c:ee").is_err());
    }
}
