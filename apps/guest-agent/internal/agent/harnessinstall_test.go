package agent

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestHarnessInstallBuildsOnlyItsOwnRecipes(t *testing.T) {
	argv, env, err := harnessInstallCommand(harnessInstallParams{ID: "claude-code", Kind: "npm", Package: "@anthropic-ai/claude-code", Version: "2.1.310"})
	if err != nil {
		t.Fatal(err)
	}
	if argv[0] != "/bin/sh" || argv[len(argv)-2] != "/opt/harnesses/claude-code" || argv[len(argv)-1] != "@anthropic-ai/claude-code@2.1.310" {
		t.Errorf("unexpected argv %v", argv)
	}
	if env["CI"] != "1" || env["PATH"] != "/usr/bin:/bin" {
		t.Error("installs must use system tools and run without prompts")
	}
	rm, _, err := harnessInstallCommand(harnessInstallParams{ID: "codex", Kind: "remove"})
	if err != nil || strings.Join(rm, " ") != "rm -rf /opt/harnesses/codex" {
		t.Errorf("remove: %v %v", rm, err)
	}
	if _, env, err := harnessInstallCommand(harnessInstallParams{ID: "x", Kind: "vendor_script", URL: "https://example.org/install.sh"}); err != nil || env["HOME"] != "/opt/harnesses/x" {
		t.Errorf("vendor script: %v %v", env, err)
	}
	argv, _, err = harnessInstallCommand(harnessInstallParams{ID: "x", Kind: "vendor_script", URL: "https://example.org/install.sh", Version: "1.0.70"})
	if err != nil || argv[len(argv)-1] != "1.0.70" || !strings.Contains(argv[2], `bash "$stage/install.sh" ${3:+"$3"}`) {
		t.Errorf("pinned vendor script: %v %v", argv, err)
	}
	// What a vendor's installer left is readied for the image's glibc, before it is made readable.
	if i, j := strings.Index(argv[2], `/usr/lib/turnpanel/glibc-programs "$1"`), strings.Index(argv[2], "chmod -R"); i < 0 || i > j {
		t.Errorf("vendor script without the glibc step: %q", argv[2])
	}
}

func TestHarnessInstallRefusesAnythingElse(t *testing.T) {
	bad := []harnessInstallParams{
		{ID: "../etc", Kind: "remove"},
		{ID: "ok", Kind: "sh"},
		{ID: "ok", Kind: "npm", Package: "x; rm -rf /", Version: "1.0.0"},
		{ID: "ok", Kind: "npm", Package: "x", Version: "latest"},
		{ID: "ok", Kind: "vendor_script", URL: "http://example.org/a.sh"},
		{ID: "ok", Kind: "vendor_script", URL: "https://example.org/a.sh; id"},
		{ID: "ok", Kind: "vendor_script", URL: "https://example.org/../a.sh"},
		{ID: "ok", Kind: "vendor_script", URL: "https://example.org/a.sh\"; id #"},
		{ID: "ok", Kind: "vendor_script", URL: "https://example.org/a.sh", Version: "1.0; id"},
		{ID: "", Kind: "remove"},
	}
	for _, p := range bad {
		if _, _, err := harnessInstallCommand(p); err == nil {
			t.Errorf("%+v should be refused", p)
		}
	}
}

func TestNpmInstallReplacesPartialTreeOnlyAfterSuccess(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "opencode")
	if err := os.MkdirAll(filepath.Join(target, "node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"package-lock.json", "node_modules/partial"} {
		if err := os.WriteFile(filepath.Join(target, name), []byte("leftover"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Verify what npm sees and deliberately leave a partial tree on its first attempt.
	npm := `#!/bin/sh
set -eu
[ "$1" = install ]
[ "$2" = --prefix ]
[ "$4" = --no-save ]
[ "$5" = --package-lock=false ]
[ "$6" = --include=optional ]
[ "$7" = opencode-ai@1.19.4 ]
[ ! -e "$3" ]
[ ! -e "$npm_config_cache" ]
mkdir -p "$3/node_modules" "$npm_config_cache"
touch "$npm_config_cache/cache"
if [ "$FAIL_INSTALL" = 1 ]; then
  touch "$3/node_modules/partial"
  exit 1
fi
touch "$3/node_modules/verified"
`
	if err := os.WriteFile(filepath.Join(root, "npm"), []byte(npm), 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(fail string) ([]byte, error) {
		cmd := exec.Command("/bin/sh", "-c", npmInstallScript, "sh", target, "opencode-ai@1.19.4")
		cmd.Env = append(os.Environ(), "PATH="+root+":"+os.Getenv("PATH"), "HOME="+root, "FAIL_INSTALL="+fail)
		return cmd.CombinedOutput()
	}
	if output, err := run("1"); err == nil {
		t.Fatalf("partial install should fail: %s", output)
	}
	if _, err := os.Stat(filepath.Join(target, "package-lock.json")); err != nil {
		t.Fatalf("failed install changed the previous tree: %v", err)
	}
	if output, err := run("0"); err != nil {
		t.Fatalf("retry: %v: %s", err, output)
	}
	if _, err := os.Stat(filepath.Join(target, "node_modules", "verified")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"package-lock.json", "node_modules/partial"} {
		if _, err := os.Stat(filepath.Join(target, name)); !os.IsNotExist(err) {
			t.Errorf("leftover %s survived: %v", name, err)
		}
	}
	if stages, err := filepath.Glob(target + ".install.*"); err != nil || len(stages) != 0 {
		t.Errorf("staging directories left behind: %v, %v", stages, err)
	}
}

func TestVendorInstallReportsFailedDownload(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash is required by vendor installers")
	}
	argv, _, err := harnessInstallCommand(harnessInstallParams{ID: "cursor", Kind: "vendor_script", URL: "https://example.org/install.sh"})
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "curl"), []byte("#!/bin/sh\nexit 6\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	argv[4] = filepath.Join(root, "cursor")
	cmd := exec.Command("bash", argv[1:]...)
	cmd.Env = append(os.Environ(), "PATH="+root+":"+os.Getenv("PATH"))
	if err := cmd.Run(); err == nil {
		t.Fatal("vendor download failure was reported as success")
	} else if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 6 {
		t.Fatalf("expected curl's exit code, got %v", err)
	}
}

// Antigravity's installer exits without installing when its program is already there, so an update has to start
// from an empty folder, and a failed one must leave the previous install in place.
func TestVendorInstallReplacesPreviousInstall(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash is required by vendor installers")
	}
	argv, _, err := harnessInstallCommand(harnessInstallParams{ID: "antigravity", Kind: "vendor_script", URL: "https://example.org/install.sh"})
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	target := filepath.Join(root, "antigravity")
	bin := filepath.Join(target, ".local", "bin", "agy")
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	// The "download" is a script that behaves like Antigravity's: it leaves an existing program alone.
	installer := `set -e
bin="$HOME/.local/bin/agy"
if [ -f "$bin" ]; then echo "already installed"; exit 0; fi
[ "$FAIL_INSTALL" != 1 ] || { mkdir -p "$HOME/partial"; exit 3; }
mkdir -p "${bin%/*}"
echo new > "$bin"
`
	if err := os.WriteFile(filepath.Join(root, "installer"), []byte(installer), 0o644); err != nil {
		t.Fatal(err)
	}
	curl := "#!/bin/sh\nwhile [ \"$1\" != -o ]; do shift; done\ncp \"$INSTALLER\" \"$2\"\n"
	if err := os.WriteFile(filepath.Join(root, "curl"), []byte(curl), 0o755); err != nil {
		t.Fatal(err)
	}
	argv[4] = target
	run := func(fail string) ([]byte, error) {
		cmd := exec.Command("bash", argv[1:]...)
		cmd.Env = append(os.Environ(), "PATH="+root+":"+os.Getenv("PATH"), "HOME="+target,
			"INSTALLER="+filepath.Join(root, "installer"), "FAIL_INSTALL="+fail)
		return cmd.CombinedOutput()
	}
	if out, err := run("1"); err == nil {
		t.Fatalf("failed install was reported as success: %s", out)
	}
	if data, err := os.ReadFile(bin); err != nil || string(data) != "old" {
		t.Fatalf("failed update didn't keep the previous install: %q %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(target, "partial")); !os.IsNotExist(err) {
		t.Errorf("failed update left its partial install: %v", err)
	}
	if out, err := run("0"); err != nil {
		t.Fatalf("update: %v: %s", err, out)
	}
	if data, err := os.ReadFile(bin); err != nil || string(data) != "new\n" {
		t.Fatalf("update kept the previous program: %q %v", data, err)
	}
	if stages, err := filepath.Glob(target + ".install.*"); err != nil || len(stages) != 0 {
		t.Errorf("staging directories left behind: %v, %v", stages, err)
	}
}

func TestNpmInstallSelectsNativeOptionalPackage(t *testing.T) {
	if _, err := exec.LookPath("npm"); err != nil {
		t.Skip("npm is required to exercise native package selection")
	}
	cpu := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	if cpu == "" {
		t.Skipf("the harness image is not built for %s", runtime.GOARCH)
	}
	root := t.TempDir()
	env := append(os.Environ(), "HOME="+root, "npm_config_offline=true", "npm_config_omit=optional",
		"npm_config_userconfig="+filepath.Join(root, "npmrc"),
		"npm_config_cache="+filepath.Join(root, "pack-cache"))
	pack := func(name string, fields map[string]any) string {
		t.Helper()
		dir := filepath.Join(root, name)
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		fields["name"], fields["version"] = name, "1.0.0"
		data, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "package.json"), data, 0o644); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("npm", "pack", "--silent", "--pack-destination", root)
		cmd.Dir, cmd.Env = dir, env
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("pack %s: %v: %s", name, err, out)
		}
		return filepath.Join(root, strings.TrimSpace(string(out)))
	}
	native := pack("harness-native", map[string]any{"cpu": []string{cpu}})
	foreign := pack("harness-foreign", map[string]any{"cpu": []string{"!" + cpu}})
	wrapper := pack("harness-wrapper", map[string]any{
		"optionalDependencies": map[string]string{
			"harness-native":  "file:" + native,
			"harness-foreign": "file:" + foreign,
		},
	})

	target := filepath.Join(root, "install")
	cmd := exec.Command("/bin/sh", "-c", npmInstallScript, "sh", target, wrapper)
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("install: %v: %s", err, out)
	}
	if _, err := os.Stat(filepath.Join(target, "node_modules", "harness-native", "package.json")); err != nil {
		t.Fatalf("native optional package wasn't installed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "node_modules", "harness-foreign")); !os.IsNotExist(err) {
		t.Fatalf("foreign package should be absent: %v", err)
	}
}
