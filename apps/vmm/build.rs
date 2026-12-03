// Finds libkrun at build time and bakes in the places the binary looks for it at run time.
//
// Build time: LIBKRUN_LIB_DIR if set, else the Homebrew prefix, else the usual system folders.
// Run time (macOS and Linux): `<exe>/../lib` and `<exe>/lib` first, so a release can ship libkrun
// and libkrunfw next to the binary, then the folder it was built against.
fn main() {
    println!("cargo:rerun-if-env-changed=LIBKRUN_LIB_DIR");
    let candidates = [
        "/opt/homebrew/opt/libkrun/lib",
        "/usr/local/opt/libkrun/lib",
        "/usr/local/lib",
        "/usr/local/lib64",
        "/usr/lib64",
        "/usr/lib/x86_64-linux-gnu",
        "/usr/lib/aarch64-linux-gnu",
        "/usr/lib",
    ];
    let dir = std::env::var("LIBKRUN_LIB_DIR").ok().or_else(|| {
        candidates
            .iter()
            .find(|d| {
                std::path::Path::new(d).join("libkrun.dylib").exists()
                    || std::path::Path::new(d).join("libkrun.so").exists()
            })
            .map(|d| d.to_string())
    });
    let Some(dir) = dir else {
        println!(
            "cargo:warning=libkrun was not found. Install it (macOS: packaging/scripts/install-krun-macos.sh) or set LIBKRUN_LIB_DIR."
        );
        println!("cargo:rustc-env=TP_LIBKRUN_DIR=/usr/local/lib");
        println!("cargo:rustc-link-lib=dylib=krun");
        return;
    };
    println!(
        "cargo:rustc-env=TP_LIBKRUN_DIR={}",
        std::path::Path::new(&dir)
            .join("../../libkrunfw/lib")
            .display()
    );
    println!("cargo:rustc-link-search=native={dir}");
    println!("cargo:rustc-link-lib=dylib=krun");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let (origin, _) = if target_os == "macos" {
        ("@executable_path", ())
    } else {
        ("$ORIGIN", ())
    };
    for rel in ["../lib", "lib"] {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{origin}/{rel}");
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,{dir}");
}
