package agent

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/system"
)

// One apk virtual package owns the space's additional constraints. apk keeps
// dependencies required by other world entries, including the entire base.
const managed = ".turnpanel-env"

var searchName = regexp.MustCompile("^[a-z0-9][a-z0-9+_.-]{0,79}$")

type packageRequest struct {
	Action   string   `json:"action"`
	Packages []string `json:"packages"`
	Query    string   `json:"query"`
	Offline  bool     `json:"offline"`
}
type packageState struct {
	Installed  map[string]string `json:"installed"`
	Applied    []string          `json:"applied"`
	Matches    []string          `json:"matches,omitempty"`
	generation uint64
}

func inventory(db []byte) (packageState, error) {
	s := packageState{Installed: map[string]string{}, Applied: []string{}}
	for _, record := range bytes.Split(db, []byte("\n\n")) {
		var name, version, deps string
		for _, line := range strings.Split(string(record), "\n") {
			if strings.HasPrefix(line, "P:") {
				name = line[2:]
			}
			if strings.HasPrefix(line, "V:") {
				version = line[2:]
			}
			if strings.HasPrefix(line, "D:") {
				deps = line[2:]
			}
			if strings.HasPrefix(line, "F:") {
				break
			}
		}
		if name == managed {
			n, err := strconv.ParseUint(version, 10, 63)
			if err != nil {
				return s, err
			}
			s.generation = n
			s.Applied = append(s.Applied, strings.Fields(deps)...)
			slices.Sort(s.Applied)
		} else if name != "" {
			s.Installed[name] = version
		}
	}
	return s, nil
}

// A failed extraction can leave a virtual package whose dependency is missing.
func (s packageState) verified() bool {
	for _, constraint := range s.Applied {
		name, _, _ := strings.Cut(constraint, "~")
		name, _, _ = strings.Cut(name, "=")
		if s.Installed[name] == "" {
			return false
		}
	}
	return true
}

func packagePlan(p packageRequest, s packageState) ([]string, error) {
	args := []string{"--cache-dir", "/var/cache/apk"}
	if p.Offline {
		args = append(args, "--no-network")
	}
	switch p.Action {
	case "inspect":
		return nil, nil
	case "search":
		if !searchName.MatchString(p.Query) {
			return nil, protocol.Errf(protocol.CodeInvalidInput, "Use an Alpine package name or part of one.")
		}
		return append(args, "search", "-q", "*"+p.Query+"*"), nil
	case "sync":
		if len(p.Packages) > 500 {
			return nil, protocol.Errf(protocol.CodeInvalidInput, "Too many package constraints.")
		}
		if len(p.Packages) > 0 {
			if _, err := system.ApkAddCommand(p.Packages); err != nil {
				return nil, err
			}
		}
		slices.Sort(p.Packages)
		if slices.Equal(p.Packages, s.Applied) && s.verified() {
			return nil, nil
		}
		if len(p.Packages) == 0 {
			return append(args, "del", managed), nil
		}
		return append(append(args, "add", "--virtual", fmt.Sprintf("%s=%d", managed, s.generation+1)), p.Packages...), nil
	default:
		return nil, protocol.Errf(protocol.CodeInvalidInput, "Unknown package operation.")
	}
}

func readPackages() (packageState, error) {
	db, err := os.ReadFile("/lib/apk/db/installed")
	if err != nil {
		return packageState{}, err
	}
	return inventory(db)
}

func (a *Agent) packages(p packageRequest) (packageState, error) {
	if a.cfg.Mode != ModeContainer {
		return packageState{}, protocol.Errf(protocol.CodeNotImplemented, "Managed packages require a container.")
	}
	a.packageLock.Lock()
	defer a.packageLock.Unlock()
	before, err := readPackages()
	if err != nil {
		return before, err
	}
	args, err := packagePlan(p, before)
	if err != nil || len(args) == 0 {
		return before, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/sbin/apk", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := children.Run(cmd); err != nil {
		reason := "Check the package names and repository access."
		if strings.Contains(stderr.String(), "No space left on device") {
			reason = "The space is out of storage. Free disk space and retry."
		} else if p.Offline {
			reason = "Check the local package cache. Network downloads are disabled."
		}
		a.log.Printf("package %s: %v: %.2048s", p.Action, err, stderr.String())
		return before, protocol.Errf(protocol.CodeInternal, "Alpine package %s failed. %s", p.Action, reason)
	}
	if p.Action == "search" {
		for _, name := range strings.Fields(stdout.String()) {
			if strings.Contains(name, p.Query) && searchName.MatchString(name) {
				before.Matches = append(before.Matches, name)
			}
			if len(before.Matches) == 100 {
				break
			}
		}
		return before, nil
	}
	after, err := readPackages()
	if err != nil {
		return after, err
	}
	if !after.verified() || !slices.Equal(after.Applied, p.Packages) {
		return after, protocol.Errf(protocol.CodeInternal, "Installed package constraints differ from the request. Check space.env.get.")
	}
	return after, nil
}
