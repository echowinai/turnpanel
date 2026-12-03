package agent

import (
	"strings"
	"testing"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/vmsetup"
)

func TestEnvironmentCommandInstallsPackagesFromTheFileAndTheRequest(t *testing.T) {
	f := vmsetup.EnvFile{APK: []string{"ffmpeg"}}
	argv, err := buildEnvironmentCommand([]string{"tree"}, f, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(argv, " ") != "apk add --no-cache tree ffmpeg" {
		t.Errorf("%v", argv)
	}
}

func TestEnvironmentCommandRunsTheSetupScriptOnlyWhenAsked(t *testing.T) {
	f := vmsetup.EnvFile{APK: []string{"git"}, SetupScript: ".env/setup.sh"}
	argv, err := buildEnvironmentCommand(nil, f, true, false)
	if err != nil || strings.Contains(strings.Join(argv, " "), "setup.sh") {
		t.Fatalf("the script must not run unless the server asks: %v %v", argv, err)
	}
	argv, err = buildEnvironmentCommand(nil, f, true, true)
	if err != nil {
		t.Fatal(err)
	}
	if argv[0] != "/bin/sh" || !strings.Contains(argv[2], "apk add --no-cache git") || !strings.Contains(argv[2], "exec /bin/sh '/space/.env/setup.sh'") {
		t.Errorf("%v", argv)
	}
}

func TestEnvironmentCommandRefusesAScriptOutsideTheSpaceFolder(t *testing.T) {
	f := vmsetup.EnvFile{SetupScript: "../etc/evil.sh"}
	if _, err := buildEnvironmentCommand(nil, f, true, true); err == nil {
		t.Fatal("a script outside /space must be refused")
	}
}

func TestEnvironmentCommandNeedsSomethingToDo(t *testing.T) {
	if _, err := buildEnvironmentCommand(nil, vmsetup.EnvFile{}, true, false); err == nil {
		t.Fatal("an empty list of packages is an error")
	}
}

func TestLoadConfigReadsTheVMOptions(t *testing.T) {
	env := mapEnv{EnvToken: "x", "TP_GUEST_SHARES": "docs=ro", "TP_GUEST_EGRESS_PORT": "3128", EnvImage: "base-2026.10.1"}
	cfg, err := LoadConfig(env, "vm", "vm")
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.VM.Shares) != 1 || cfg.VM.EgressPort != 3128 || cfg.VM.ImageVersion != "base-2026.10.1" {
		t.Errorf("%+v", cfg.VM)
	}
	if _, err := LoadConfig(mapEnv{EnvToken: "x", "TP_GUEST_SHARES": "bad"}, "vm", "vm"); err == nil {
		t.Error("a malformed share list must stop the agent with a clear message")
	}
	// Host mode ignores them.
	if _, err := LoadConfig(mapEnv{EnvToken: "x", EnvSocket: "/s", EnvRoot: "/r", "TP_GUEST_SHARES": "bad"}, "host", "vm"); err != nil {
		t.Errorf("host mode does not read VM options: %v", err)
	}
}

func TestLoadConfigInAContainerReadsTheVMOptionsAndDialsTheSocket(t *testing.T) {
	cfg, err := LoadConfig(mapEnv{EnvToken: "x", "TP_GUEST_SHARES": "docs=rw"}, "container", "vm")
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.VM.Container || len(cfg.VM.Shares) != 1 {
		t.Errorf("a container brings the VM's options up with Container set: %+v", cfg.VM)
	}
	if cfg.Socket != ContainerSocket {
		t.Errorf("socket = %q, want the one turnpanel-sandbox mounts", cfg.Socket)
	}
	if cfg.GiveUpAfter != 0 {
		t.Error("an agent in a container waits for the host like one in a VM")
	}
}
