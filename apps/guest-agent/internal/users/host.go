package users

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Host is the backend for host mode: no user switching, homes are folders
// under <root>/home. It exists so the same server code paths run without a VM.
type Host struct {
	HomeRoot string
}

func (h *Host) homeOf(name string) string { return filepath.Join(h.HomeRoot, name) }

func (h *Host) Ensure(name string, _ uint32, _ string) error {
	if err := ValidateName(name); err != nil {
		return err
	}
	return os.MkdirAll(h.homeOf(name), 0o700)
}

func (h *Host) Remove(name string, keepHome bool) error {
	if err := ValidateName(name); err != nil {
		return err
	}
	if keepHome {
		return nil
	}
	return os.RemoveAll(h.homeOf(name))
}

func (h *Host) Lookup(name string) (Identity, error) {
	if err := ValidateName(name); err != nil {
		return Identity{}, err
	}
	home := h.homeOf(name)
	if st, err := os.Stat(home); err != nil || !st.IsDir() {
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return Identity{}, err
		}
		return Identity{}, protocol.Errf(protocol.CodeNotFound,
			"user %q does not exist in this space. Call users.ensure first.", name)
	}
	return Identity{Name: name, Home: home, VMHome: "/home/" + name}, nil
}

func (h *Host) Do(_ string, fn func() error) error { return fn() }
