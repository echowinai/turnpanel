// Package fs implements the fs.* methods and secret files. Paths from the host
// are VM paths; a PathMapper turns them into real paths and is where host mode
// keeps everything inside its folder.
package fs

import (
	"errors"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// PathMapper turns a VM path into the real path to operate on, or refuses it.
type PathMapper interface {
	Resolve(vmPath string) (string, error)
}

// Direct is the VM mapper: the VM's paths are the real paths. Access control is
// the member's Linux permissions, applied by acting as the member.
type Direct struct{}

func (Direct) Resolve(vmPath string) (string, error) {
	if !path.IsAbs(vmPath) {
		return "", notAbsolute(vmPath)
	}
	return path.Clean(vmPath), nil
}

// HostMapper maps /space, /work and /home/<user> to folders on this machine so
// a space in host mode behaves like a VM without being able to touch the rest
// of it. /space is Root/space unless SpaceDir names another folder (a space
// folder the user chose).
type HostMapper struct {
	Root     string
	SpaceDir string
	// Shares are the granted host folders, reachable at /mnt/<Name> like in a VM.
	Shares []Share
}

// Share is a granted host folder (space-runtime.md section 5).
type Share struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	ReadOnly bool   `json:"readOnly"`
}

// WriteChecker is implemented by mappers that know some places are read-only.
type WriteChecker interface {
	// CheckWrite refuses a change under a read-only granted folder.
	CheckWrite(vmPath string) error
}

func (m *HostMapper) share(vmPath string) (Share, bool) {
	clean := path.Clean(vmPath)
	for _, s := range m.Shares {
		prefix := "/mnt/" + s.Name
		if clean == prefix || strings.HasPrefix(clean, prefix+"/") {
			return s, true
		}
	}
	return Share{}, false
}

func (m *HostMapper) CheckWrite(vmPath string) error {
	if s, ok := m.share(vmPath); ok && s.ReadOnly {
		return protocol.Errf(protocol.CodeForbidden,
			"the folder %q is shared read-only. Ask a space admin to share it read-write to change it.", s.Name)
	}
	return nil
}

var homeUser = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

func (m *HostMapper) spaceDir() string {
	if m.SpaceDir != "" {
		return m.SpaceDir
	}
	return filepath.Join(m.Root, "space")
}

// roots are the folders a path may end up in once symlinks are resolved.
func (m *HostMapper) roots() []string {
	roots := []string{m.spaceDir(), filepath.Join(m.Root, "work"), filepath.Join(m.Root, "home")}
	for _, s := range m.Shares {
		roots = append(roots, s.Path)
	}
	return roots
}

func (m *HostMapper) Resolve(vmPath string) (string, error) {
	if !path.IsAbs(vmPath) {
		return "", notAbsolute(vmPath)
	}
	// Clean first so ".." is resolved lexically, then the result must still be
	// under a known root; symlinks are checked after that.
	clean := path.Clean(vmPath)
	parts := strings.Split(strings.TrimPrefix(clean, "/"), "/")
	var base string // the folder this VM path starts in
	var rest []string
	switch {
	case parts[0] == "space":
		base, rest = m.spaceDir(), parts[1:]
	case parts[0] == "work":
		base, rest = filepath.Join(m.Root, "work"), parts[1:]
	case parts[0] == "mnt" && len(parts) >= 2 && m.hasShare(parts[1]):
		base, rest = m.sharePath(parts[1]), parts[2:]
	case parts[0] == "home" && len(parts) >= 2 && homeUser.MatchString(parts[1]):
		base, rest = filepath.Join(m.Root, "home", parts[1]), parts[2:]
	default:
		return "", outside(vmPath)
	}
	real := filepath.Join(append([]string{base}, rest...)...)
	if err := confine(m.roots(), real); err != nil {
		return "", outside(vmPath)
	}
	return real, nil
}

func (m *HostMapper) hasShare(name string) bool {
	return m.sharePath(name) != ""
}

func (m *HostMapper) sharePath(name string) string {
	for _, s := range m.Shares {
		if s.Name == name {
			return s.Path
		}
	}
	return ""
}

// confine checks that target, after resolving symlinks in every existing part
// of it, is still inside one of the allowed roots (so a link from /space to
// /work is fine but a link to the rest of the machine is not). The part that
// does not exist yet (a file about to be created) cannot be a symlink, so it
// is checked through its parent.
func confine(roots []string, target string) error {
	existing := target
	var missing []string
	for {
		resolved, err := filepath.EvalSymlinks(existing)
		if err == nil {
			existing = resolved
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		// A dangling symlink reports ErrNotExist too; refuse it rather than
		// let a create follow it out of the root.
		if _, lerr := os.Lstat(existing); lerr == nil {
			return errors.New("dangling symlink")
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			return err
		}
		missing = append([]string{filepath.Base(existing)}, missing...)
		existing = parent
	}
	full := filepath.Join(append([]string{existing}, missing...)...)
	for _, root := range roots {
		// A root that does not exist yet cannot be resolved; compare against it
		// as written.
		realRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			realRoot = root
		}
		rel, err := filepath.Rel(realRoot, full)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return nil
		}
	}
	return errors.New("escapes the space")
}

func notAbsolute(p string) error {
	return protocol.Errf(protocol.CodeInvalidInput, "the path %q is not absolute. Use a full path such as /space or /work.", p)
}

func outside(p string) error {
	return protocol.Errf(protocol.CodeForbidden,
		"the path %q is outside this space. Use a path under /space, /work or your /home folder.", p)
}
