// Package sandbox runs one container space (docs/specs/space-runtime.md section 9): rootless, in its own
// user, mount, PID, network, UTS, IPC and cgroup namespaces, with the base image as a read-only root, the
// data folder at /data, the space folder and granted folders as bind mounts, a TAP card behind the space's
// gvproxy, cgroup limits and a seccomp filter, and the guest agent as PID 1.
//
// What to do is decided by plain functions (this file, seccomp.go, acl.go, subids.go) so it can be tested
// on any machine; only the _linux.go files touch the system.
package sandbox

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Config is the JSON file the server writes for a container (apps/server/src/runtime/sandbox-config.ts).
type Config struct {
	SpaceID   string `json:"spaceId"`
	Vcpus     int    `json:"vcpus"`
	MemoryMiB int    `json:"memoryMiB"`
	// Uncapped leaves CPU and memory without limits, so the container may use all of the machine's (decided
	// 2026-11-14); Vcpus and MemoryMiB are then only what the space would be capped at.
	Uncapped bool `json:"uncapped,omitempty"`
	// Image is the base image file; Rootfs is the folder it is unpacked into, once per version.
	Image  string `json:"image"`
	Rootfs string `json:"rootfs"`
	// Data is the space's data folder, mounted at /data.
	Data        string            `json:"data"`
	Shares      []Share           `json:"shares"`
	GuestSocket string            `json:"guestSocket"`
	Network     Network           `json:"network"`
	Exec        Exec              `json:"exec"`
	Env         map[string]string `json:"env"`
	Console     string            `json:"consoleOutput"`
	Protected   Protected         `json:"protected"`
}

type Share struct {
	Tag          string `json:"tag"`
	Path         string `json:"path"`
	Kind         string `json:"kind"` // "space" or "granted"
	ReadOnly     bool   `json:"readOnly,omitempty"`
	ExpectedPath string `json:"expectedPath,omitempty"`
}

type Network struct {
	// Socket is gvproxy's vfkit socket; Local is where the helper binds its end of it.
	Socket string `json:"socket"`
	Local  string `json:"local"`
	Mac    string `json:"mac"`
}

type Exec struct {
	Path string   `json:"path"`
	Args []string `json:"args"`
}

// Protected are the folders a granted share may never be or be inside (space-runtime.md section 5).
type Protected struct {
	DataDir string `json:"dataDir"`
	Home    string `json:"home"`
}

// TokenVar carries the guest's boot token, as for turnpanel-vmm: never in the file or on a command line.
const TokenVar = "TP_VMM_GUEST_TOKEN"

var tagName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`)
var macAddr = regexp.MustCompile(`^([0-9a-f]{2}:){5}[0-9a-f]{2}$`)

// Load reads and checks a config file. Shares are checked separately (CheckShares), since they touch the disk.
func Load(path string) (Config, error) {
	var c Config
	b, err := os.ReadFile(path)
	if err != nil {
		return c, err
	}
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return c, fmt.Errorf("%s isn't a valid container configuration: %w", path, err)
	}
	return c, c.validate()
}

func (c Config) validate() error {
	switch {
	case !tagName.MatchString(c.SpaceID):
		return fmt.Errorf("spaceId %q isn't a plain name", c.SpaceID)
	case c.Vcpus < 1 || c.Vcpus > 256:
		return fmt.Errorf("vcpus must be between 1 and 256, not %d", c.Vcpus)
	case c.MemoryMiB < 128:
		return fmt.Errorf("memoryMiB must be at least 128, not %d", c.MemoryMiB)
	case !macAddr.MatchString(c.Network.Mac):
		return fmt.Errorf("network.mac %q isn't a MAC address", c.Network.Mac)
	case c.Exec.Path == "" || !strings.HasPrefix(c.Exec.Path, "/"):
		return errors.New("exec.path must be a full path inside the container")
	}
	for name, p := range map[string]string{
		"image": c.Image, "rootfs": c.Rootfs, "data": c.Data, "guestSocket": c.GuestSocket,
		"network.socket": c.Network.Socket, "network.local": c.Network.Local, "consoleOutput": c.Console,
		"protected.dataDir": c.Protected.DataDir,
	} {
		if !filepath.IsAbs(p) {
			return fmt.Errorf("%s must be a full path, not %q", name, p)
		}
	}
	// The guest socket's folder is bind-mounted into the container (makeDev), so it must hold nothing else of the host's.
	if d := filepath.Dir(c.GuestSocket); d == filepath.Dir(c.Network.Socket) || d == filepath.Dir(c.Network.Local) {
		return errors.New("guestSocket must be in a folder of its own, apart from the network sockets")
	}
	spaces := 0
	seen := map[string]bool{}
	for _, s := range c.Shares {
		if seen[s.Tag] {
			return fmt.Errorf("the share %q is listed twice", s.Tag)
		}
		seen[s.Tag] = true
		switch s.Kind {
		case "space":
			spaces++
			if s.Tag != "space" {
				return fmt.Errorf("the space folder share must be tagged \"space\", not %q", s.Tag)
			}
		case "granted":
			if s.Tag == "space" || !tagName.MatchString(s.Tag) {
				return fmt.Errorf("%q can't be a granted folder's name", s.Tag)
			}
		default:
			return fmt.Errorf("share %q has kind %q; use space or granted", s.Tag, s.Kind)
		}
	}
	if spaces != 1 {
		return errors.New("the configuration needs exactly one space folder share")
	}
	return nil
}

// Refusal is a share the rules refuse: the person's request is the problem (exit code 3).
type Refusal struct{ Msg string }

func (r *Refusal) Error() string { return r.Msg }

// Folders that are never shared themselves (their children may be), and whose whole tree is never shared.
// The same lists as apps/vmm/src/shares.rs.
var systemExact = []string{
	"/", "/Users", "/home", "/Volumes", "/Library", "/Applications", "/private", "/var", "/tmp", "/mnt",
	"/media", "/opt", "/srv", "/usr", "/usr/local",
}
var systemTrees = []string{
	"/System", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys", "/etc", "/lib", "/lib32", "/lib64", "/run",
	"/root", "/private/etc", "/private/var/db", "/private/var/root", "/Library/Keychains", "/usr/bin",
	"/usr/sbin", "/usr/lib", "/usr/libexec", "/usr/share",
}

// CheckShare returns the real path to mount, or why the share is refused (space-runtime.md section 5).
func CheckShare(s Share, p Protected) (string, error) {
	real, err := filepath.EvalSymlinks(s.Path)
	if err == nil {
		real, err = filepath.Abs(real)
	}
	if err != nil {
		return "", &Refusal{fmt.Sprintf("The folder %s for share %q cannot be used: %v. Check that it exists and TurnPanel may read it.", s.Path, s.Tag, err)}
	}
	if st, err := os.Stat(real); err != nil || !st.IsDir() {
		return "", &Refusal{fmt.Sprintf("The share %q points at %s, which is not a folder.", s.Tag, real)}
	}
	if s.Kind == "space" {
		if s.ExpectedPath == "" {
			return "", &Refusal{fmt.Sprintf("The space folder share %q has no expectedPath, so it cannot be checked.", s.Tag)}
		}
		expected := canonical(s.ExpectedPath)
		if real != expected {
			return "", &Refusal{fmt.Sprintf("The space folder %s resolves to %s, not %s. A link inside the space's data would expose another folder, so it was refused.", s.Path, real, expected)}
		}
		return real, nil
	}
	if why := refusedBySystemRules(real, p); why != "" {
		return "", &Refusal{fmt.Sprintf("The folder %s (share %q) cannot be shared: %s.", real, s.Tag, why)}
	}
	// A folder that holds the data folder may be shared (decided 2026-10-27): the space can then reach it.
	if data := canonical(p.DataDir); within(real, data) {
		return "", &Refusal{fmt.Sprintf("The folder %s (share %q) cannot be shared: it is or is inside TurnPanel's data folder %s.", real, s.Tag, data)}
	}
	return real, nil
}

func refusedBySystemRules(real string, p Protected) string {
	if real == "/" {
		return "it is the root of the file system"
	}
	home := p.Home
	if home == "" {
		home = os.Getenv("HOME")
	}
	if home != "" {
		home = canonical(home)
		if real == home {
			return "it is your home folder itself; share a folder inside it"
		}
		if within(home, real) {
			return "it contains your home folder"
		}
	}
	for _, d := range systemExact {
		if real == canonical(d) {
			return d + " is a system folder"
		}
	}
	for _, d := range systemTrees {
		if within(real, canonical(d)) {
			return "it is inside " + d + ", a system folder"
		}
	}
	return ""
}

// within reports whether path is dir or inside it.
func within(path, dir string) bool {
	if path == dir {
		return true
	}
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, "../")
}

func canonical(p string) string {
	if real, err := filepath.EvalSymlinks(p); err == nil {
		if abs, err := filepath.Abs(real); err == nil {
			return abs
		}
	}
	return filepath.Clean(p)
}
