package users

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	osuser "os/user"
	"strconv"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Runner runs an external command. It is a field so tests can check the
// adduser/deluser command lines without root or Alpine.
type Runner func(name string, args ...string) ([]byte, error)

func ExecRunner(name string, args ...string) ([]byte, error) {
	return children.CombinedOutput(exec.Command(name, args...))
}

// SharedGroup is the group every member belongs to; /work is group-writable
// by it (guest-agent.md section 4).
const SharedGroup = "space"

// VM manages real Linux users with BusyBox adduser/deluser (Alpine).
type VM struct {
	Run Runner
	// Lookup and LookupGroup are replaceable for tests.
	LookupUser  func(name string) (*osuser.User, error)
	LookupGroup func(name string) (*osuser.Group, error)
}

func NewVM() *VM {
	return &VM{Run: ExecRunner, LookupUser: osuser.Lookup, LookupGroup: osuser.LookupGroup}
}

func (v *VM) Ensure(name string, uid uint32, displayName string) error {
	if err := ValidateName(name); err != nil {
		return err
	}
	if _, err := v.LookupUser(name); err == nil {
		return nil
	}
	// The shared group may not exist on a fresh image.
	if _, err := v.LookupGroup(SharedGroup); err != nil {
		if out, err := v.Run("addgroup", "-S", SharedGroup); err != nil {
			return fmt.Errorf("addgroup %s: %v: %s", SharedGroup, err, out)
		}
	}
	// -D: no password; -u: the stable uid from the space database; the comment
	// carries the display name for tools like `finger` and `ps`.
	args := []string{"-D", "-u", strconv.FormatUint(uint64(uid), 10), "-h", "/home/" + name, "-s", "/bin/sh"}
	if displayName != "" {
		args = append(args, "-g", displayName)
	}
	args = append(args, name)
	if out, err := v.Run("adduser", args...); err != nil {
		return fmt.Errorf("adduser %s: %v: %s", name, err, out)
	}
	if out, err := v.Run("addgroup", name, SharedGroup); err != nil {
		return fmt.Errorf("addgroup %s %s: %v: %s", name, SharedGroup, err, out)
	}
	// Harness logins live in the home, so other members must not read it.
	return os.Chmod("/home/"+name, 0o700)
}

func (v *VM) Remove(name string, keepHome bool) error {
	if err := ValidateName(name); err != nil {
		return err
	}
	if _, err := v.LookupUser(name); err != nil {
		return nil
	}
	args := []string{}
	if !keepHome {
		args = append(args, "--remove-home")
	}
	args = append(args, name)
	if out, err := v.Run("deluser", args...); err != nil {
		return fmt.Errorf("deluser %s: %v: %s", name, err, out)
	}
	return nil
}

func (v *VM) Lookup(name string) (Identity, error) {
	if err := ValidateName(name); err != nil {
		return Identity{}, err
	}
	u, err := v.LookupUser(name)
	if err != nil {
		var unknown osuser.UnknownUserError
		if errors.As(err, &unknown) {
			return Identity{}, protocol.Errf(protocol.CodeNotFound,
				"user %q does not exist in this space. Call users.ensure first.", name)
		}
		return Identity{}, err
	}
	uid, _ := strconv.ParseUint(u.Uid, 10, 32)
	gid, _ := strconv.ParseUint(u.Gid, 10, 32)
	id := Identity{Name: name, Home: u.HomeDir, VMHome: u.HomeDir, Switch: true, UID: uint32(uid), GID: uint32(gid)}
	if gids, err := u.GroupIds(); err == nil {
		for _, g := range gids {
			if n, err := strconv.ParseUint(g, 10, 32); err == nil {
				id.Groups = append(id.Groups, uint32(n))
			}
		}
	}
	return id, nil
}
