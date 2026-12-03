package agent

import (
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/system"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/vmsetup"
)

const (
	spaceDir     = "/space"
	envFilePath  = "/space/space.env.toml"
	envFileLimit = 256 << 10
)

// readEnvFile loads the space environment file. A missing file is an empty one.
func readEnvFile(path string) (vmsetup.EnvFile, error) {
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return vmsetup.EnvFile{}, nil
	}
	if err != nil {
		return vmsetup.EnvFile{}, err
	}
	if len(b) > envFileLimit {
		return vmsetup.EnvFile{}, fmt.Errorf("%s is larger than %d bytes", path, envFileLimit)
	}
	return vmsetup.ParseEnvFile(string(b))
}

// environmentCommand builds what env.apply runs as root: apk add for the packages, then optionally
// the setup script. Every package name and the script path are checked first, so nothing a member
// writes into the file can add shell syntax.
func (a *Agent) environmentCommand(packages []string, fromFile, runSetup bool) ([]string, error) {
	var f vmsetup.EnvFile
	if fromFile || runSetup {
		var err error
		if f, err = readEnvFile(envFilePath); err != nil {
			return nil, protocol.Errf(protocol.CodeInvalidInput, "the space environment file cannot be read: %v. Fix %s and apply again.", err, envFilePath)
		}
	}
	return buildEnvironmentCommand(packages, f, fromFile, runSetup)
}

// buildEnvironmentCommand is environmentCommand without the file read.
func buildEnvironmentCommand(packages []string, f vmsetup.EnvFile, fromFile, runSetup bool) ([]string, error) {
	script := ""
	if fromFile || runSetup {
		packages = append(append([]string{}, packages...), f.APK...)
	}
	if runSetup {
		var err error
		if script, err = f.SetupScriptPath(spaceDir); err != nil {
			return nil, protocol.Errf(protocol.CodeInvalidInput, "%v.", err)
		}
	}
	if script == "" {
		return system.ApkAddCommand(packages)
	}
	var b strings.Builder
	b.WriteString("set -e\n")
	if len(packages) > 0 {
		argv, err := system.ApkAddCommand(packages)
		if err != nil {
			return nil, err
		}
		b.WriteString(strings.Join(argv, " ") + "\n")
	}
	b.WriteString("exec /bin/sh '" + script + "'\n")
	return []string{"/bin/sh", "-c", b.String()}, nil
}

// reapplyEnvironment installs the space's packages again after the system layer was rebuilt for a
// new base image. It never runs the setup script: that needs an admin's approval, which only the
// server knows (it asks for it with env.apply runSetup). Failures are logged, not fatal: the space
// still boots, and the Runtime page shows the log.
func (a *Agent) reapplyEnvironment() {
	f, err := readEnvFile(envFilePath)
	if err != nil {
		a.log.Printf("environment: %v", err)
		return
	}
	if len(f.APK) == 0 {
		return
	}
	argv, err := system.ApkAddCommand(f.APK)
	if err != nil {
		a.log.Printf("environment: %v", err)
		return
	}
	a.log.Printf("environment: installing %d package(s) again for the new base image", len(f.APK))
	out, err := children.CombinedOutput(exec.Command(argv[0], argv[1:]...))
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		a.log.Printf("environment: apk: %s", line)
	}
	if err != nil {
		a.log.Printf("environment: installing the packages failed: %v", err)
	}
}
