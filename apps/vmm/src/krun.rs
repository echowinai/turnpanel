//! The libkrun calls. Declared by hand because the surface is small and a
//! bindings generator would need libclang at build time.

use std::convert::Infallible;
use std::ffi::{CString, c_char, c_int};
use std::path::PathBuf;
use std::process::ExitCode;
use turnpanel_vmm::{Config, Network, ShareKind, parse_mac};

unsafe extern "C" {
    fn krun_init_log(target_fd: c_int, level: u32, style: u32, options: u32) -> i32;
    fn krun_create_ctx() -> i32;
    fn krun_set_vm_config(ctx: u32, vcpus: u8, ram_mib: u32) -> i32;
    fn krun_set_root(ctx: u32, root_path: *const c_char) -> i32;
    fn krun_add_disk3(
        ctx: u32,
        block_id: *const c_char,
        path: *const c_char,
        format: u32,
        read_only: bool,
        direct_io: bool,
        sync_mode: u32,
    ) -> i32;
    fn krun_set_root_disk_remount(
        ctx: u32,
        device: *const c_char,
        fstype: *const c_char,
        options: *const c_char,
    ) -> i32;
    fn krun_add_virtiofs4(
        ctx: u32,
        tag: *const c_char,
        path: *const c_char,
        shm_size: u64,
        read_only: bool,
        semantics: u32,
    ) -> i32;
    fn krun_add_net_unixgram(
        ctx: u32,
        path: *const c_char,
        fd: c_int,
        mac: *mut u8,
        features: u32,
        flags: u32,
    ) -> i32;
    fn krun_disable_implicit_vsock(ctx: u32) -> i32;
    fn krun_add_vsock(ctx: u32, tsi_features: u32) -> i32;
    fn krun_add_vsock_port2(ctx: u32, port: u32, path: *const c_char, listen: bool) -> i32;
    fn krun_set_exec(
        ctx: u32,
        path: *const c_char,
        argv: *const *const c_char,
        envp: *const *const c_char,
    ) -> i32;
    fn krun_set_workdir(ctx: u32, path: *const c_char) -> i32;
    fn krun_set_console_output(ctx: u32, path: *const c_char) -> i32;
    fn krun_start_enter(ctx: u32) -> i32;
    fn krun_free_ctx(ctx: u32) -> i32;
    fn krun_get_max_vcpus() -> i32;
    fn krun_set_gpu_options2(ctx: u32, virgl_flags: u32, shm_size: u64) -> i32;
    fn krun_has_feature(feature: u64) -> i32;
}

const KRUN_DISK_FORMAT_RAW: u32 = 0;
/// Honour flushes but skip the drive-level flush on macOS: the recommended mode.
const KRUN_SYNC_RELAXED: u32 = 1;
const KRUN_SEMANTICS_LINUX_COMPLETE: u32 = 0;
const KRUN_SEMANTICS_LINUX_SIMPLIFIED: u32 = 1;
const NET_FLAG_VFKIT: u32 = 1;
/// csum, guest csum, guest tso4, guest ufo, host tso4, host ufo (libkrun's COMPAT_NET_FEATURES).
const NET_FEATURES: u32 = (1 << 0) | (1 << 1) | (1 << 7) | (1 << 10) | (1 << 11) | (1 << 14);
/// Vulkan through Venus, and no OpenGL (virgl): what krunkit passes.
const VIRGLRENDERER_VENUS: u32 = 1 << 6;
const VIRGLRENDERER_NO_VIRGL: u32 = 1 << 7;
const KRUN_FEATURE_GPU: u64 = 2;
const TSI_HIJACK_INET: u32 = 1;
const TSI_HIJACK_UNIX: u32 = 2;

/// libkrun loads the kernel library (libkrunfw) by bare name with dlopen, which on macOS only
/// searches the system folders (and DYLD_FALLBACK_LIBRARY_PATH). This finds the folder where it
/// really is: TP_LIBKRUNFW_DIR, next to the executable, the folder libkrun was built against,
/// then the usual install folders.
pub fn find_libkrunfw_dir() -> Option<PathBuf> {
    let (versioned, plain) = if cfg!(target_os = "macos") {
        ("libkrunfw.5.dylib", "libkrunfw.dylib")
    } else {
        ("libkrunfw.so.5", "libkrunfw.so")
    };
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(d) = std::env::var_os("TP_LIBKRUNFW_DIR") {
        dirs.push(d.into());
    }
    if let Some(e) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    {
        dirs.push(e.join("../lib"));
        dirs.push(e.join("lib"));
    }
    dirs.push(env!("TP_LIBKRUN_DIR").into());
    for d in [
        "/opt/homebrew/opt/libkrunfw/lib",
        "/usr/local/opt/libkrunfw/lib",
        "/opt/homebrew/lib",
        "/usr/local/lib",
        "/usr/local/lib64",
        "/usr/lib64",
        "/usr/lib",
    ] {
        dirs.push(d.into());
    }
    dirs.into_iter()
        .find(|d| d.join(versioned).exists() || d.join(plain).exists())
}

fn own(s: CString, keep: &mut Vec<CString>) -> *const c_char {
    keep.push(s);
    keep.last().map_or(std::ptr::null(), |c| c.as_ptr())
}

fn cstr(s: impl AsRef<std::ffi::OsStr>) -> Result<CString, String> {
    use std::os::unix::ffi::OsStrExt;
    CString::new(s.as_ref().as_bytes())
        .map_err(|_| format!("{:?} contains a NUL byte.", s.as_ref()))
}

fn check(call: &str, rc: i32) -> Result<i32, String> {
    if rc < 0 {
        let reason = std::io::Error::from_raw_os_error(-rc);
        Err(format!("libkrun {call} failed: {reason} (code {rc})."))
    } else {
        Ok(rc)
    }
}

pub fn probe() -> ExitCode {
    // SAFETY: plain calls with no pointers.
    unsafe {
        let ctx = krun_create_ctx();
        if ctx < 0 {
            eprintln!("turnpanel-vmm: libkrun could not create a context (code {ctx}).");
            return ExitCode::from(4);
        }
        let max = krun_get_max_vcpus();
        // libkrun is built with or without its GPU device; only a build with it can take `gpu`.
        let gpu = krun_has_feature(KRUN_FEATURE_GPU) == 1;
        krun_free_ctx(ctx as u32);
        println!("{{\"libkrun\":true,\"maxVcpus\":{max},\"gpu\":{gpu}}}");
    }
    ExitCode::SUCCESS
}

/// Sets up the VM and enters it. `Ok` is never returned: on success libkrun
/// exits the process when the guest stops.
pub fn run(
    cfg: &Config,
    share_paths: &[PathBuf],
    token: Option<&str>,
) -> Result<Infallible, String> {
    // Keep every CString alive until krun_start_enter: libkrun may keep the pointers.
    let mut keep: Vec<CString> = Vec::new();

    // SAFETY: every pointer passed below comes from a CString kept alive in `keep`
    // or an array that outlives the call; ctx is the id libkrun returned.
    unsafe {
        check(
            "init_log",
            krun_init_log(-1, cfg.log_level.unwrap_or(1), 2, 1),
        )?;
        let ctx = check("create_ctx", krun_create_ctx())? as u32;
        check(
            "set_vm_config",
            krun_set_vm_config(ctx, cfg.vcpus, cfg.memory_mib),
        )?;

        if let Some(dir) = &cfg.root_dir {
            check("set_root", krun_set_root(ctx, own(cstr(dir)?, &mut keep)))?;
        }
        for d in &cfg.disks {
            check(
                "add_disk",
                krun_add_disk3(
                    ctx,
                    own(cstr(&d.id)?, &mut keep),
                    own(cstr(&d.path)?, &mut keep),
                    KRUN_DISK_FORMAT_RAW,
                    d.read_only,
                    false,
                    KRUN_SYNC_RELAXED,
                ),
            )?;
        }
        if let Some(root) = &cfg.root_disk {
            let opts = root.options.as_deref().map(cstr).transpose()?;
            let opts_ptr = match opts {
                Some(o) => own(o, &mut keep),
                None => std::ptr::null(),
            };
            check(
                "set_root_disk_remount",
                krun_set_root_disk_remount(
                    ctx,
                    own(cstr(&root.device)?, &mut keep),
                    own(cstr(&root.fstype)?, &mut keep),
                    opts_ptr,
                ),
            )?;
        }

        for (share, real) in cfg.shares.iter().zip(share_paths) {
            // The space folder keeps guest ownership as real attributes; a granted
            // folder is the person's own and must not collect extended attributes.
            let semantics = match share.kind {
                ShareKind::Space => KRUN_SEMANTICS_LINUX_COMPLETE,
                ShareKind::Granted => KRUN_SEMANTICS_LINUX_SIMPLIFIED,
            };
            check(
                "add_virtiofs",
                krun_add_virtiofs4(
                    ctx,
                    own(cstr(&share.tag)?, &mut keep),
                    own(cstr(real.as_os_str())?, &mut keep),
                    0,
                    share.read_only,
                    semantics,
                ),
            )?;
        }

        // vm-networking.md section 1: a virtio-net card behind gvproxy, TSI off. The
        // vsock device is added explicitly so TSI is not switched on by default.
        let tsi = if matches!(cfg.network, Network::Tsi) {
            // macOS libkrun cannot hijack Unix sockets.
            if cfg!(target_os = "macos") {
                TSI_HIJACK_INET
            } else {
                TSI_HIJACK_INET | TSI_HIJACK_UNIX
            }
        } else {
            0
        };
        check("disable_implicit_vsock", krun_disable_implicit_vsock(ctx))?;
        check("add_vsock", krun_add_vsock(ctx, tsi))?;
        if let Network::Gvproxy { socket, mac } = &cfg.network {
            let mut mac = parse_mac(mac)?;
            check(
                "add_net_unixgram",
                krun_add_net_unixgram(
                    ctx,
                    own(cstr(socket)?, &mut keep),
                    -1,
                    mac.as_mut_ptr(),
                    NET_FEATURES,
                    NET_FLAG_VFKIT,
                ),
            )?;
        }
        if let Some(gpu) = &cfg.gpu {
            check(
                "set_gpu_options",
                krun_set_gpu_options2(
                    ctx,
                    VIRGLRENDERER_VENUS | VIRGLRENDERER_NO_VIRGL,
                    gpu.vram_mib * 1024 * 1024,
                ),
            )?;
        }
        if let Some(v) = &cfg.vsock {
            check(
                "add_vsock_port",
                krun_add_vsock_port2(ctx, v.port, own(cstr(&v.socket)?, &mut keep), false),
            )?;
        }
        if let Some(out) = &cfg.console_output {
            check(
                "set_console_output",
                krun_set_console_output(ctx, own(cstr(out)?, &mut keep)),
            )?;
        }

        let mut env: Vec<String> = cfg.env.iter().map(|(k, v)| format!("{k}={v}")).collect();
        if let Some(t) = token {
            env.push(format!("TP_GUEST_TOKEN={t}"));
        }
        let envp = c_array(&env, &mut keep)?;
        let mut argv_src = vec![cfg.exec.path.clone()];
        argv_src.extend(cfg.exec.args.iter().cloned());
        let argv = c_array(&argv_src, &mut keep)?;
        if let Some(w) = &cfg.exec.workdir {
            check(
                "set_workdir",
                krun_set_workdir(ctx, own(cstr(w)?, &mut keep)),
            )?;
        }
        // argv[0] is the program itself; libkrun takes the arguments after it.
        let argv_tail: Vec<*const c_char> = argv.ptrs.iter().skip(1).copied().collect();
        check(
            "set_exec",
            krun_set_exec(
                ctx,
                own(cstr(&cfg.exec.path)?, &mut keep),
                argv_tail.as_ptr(),
                envp.ptrs.as_ptr(),
            ),
        )?;

        let rc = krun_start_enter(ctx);
        // krun_start_enter only returns when the VM could not start.
        Err(match check("start_enter", rc) {
            Err(m) => m,
            Ok(_) => "libkrun returned without starting the VM.".into(),
        })
    }
}

/// A NULL-terminated array of C strings.
struct CArray {
    ptrs: Vec<*const c_char>,
}

fn c_array(items: &[String], keep: &mut Vec<CString>) -> Result<CArray, String> {
    let start = keep.len();
    for s in items {
        keep.push(cstr(s)?);
    }
    let mut ptrs: Vec<*const c_char> = keep[start..].iter().map(|c| c.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    Ok(CArray { ptrs })
}
