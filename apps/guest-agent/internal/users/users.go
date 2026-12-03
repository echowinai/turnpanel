// Package users maps the host's notion of a member ("m-<shortid>") to
// something processes can run as. In a VM that is a real Linux user; in host
// mode every member is the current OS user and only the home folder differs.
package users

import (
	"regexp"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Identity is what the process and file code need to act for a member.
type Identity struct {
	Name string
	// Home is the real path of the home directory on this machine.
	Home string
	// VMHome is the path the host knows (/home/<name>).
	VMHome string
	// Switch is true when child processes must change uid/gid. Host mode never
	// switches.
	Switch bool
	UID    uint32
	GID    uint32
	Groups []uint32
}

// Backend creates, removes and finds members' users.
type Backend interface {
	Ensure(name string, uid uint32, displayName string) error
	Remove(name string, keepHome bool) error
	Lookup(name string) (Identity, error)
	// Do runs fn with file-system access limited to what the member may
	// touch. In a VM that is the member's uid; in host mode it just runs fn.
	Do(name string, fn func() error) error
}

// Names are interpolated into paths and command lines, so the shape is
// restricted rather than escaped.
var validName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

var reserved = map[string]bool{"root": true, "nobody": true, "daemon": true}

func ValidateName(name string) error {
	if !validName.MatchString(name) || reserved[name] {
		return protocol.Errf(protocol.CodeInvalidInput,
			"%q is not a valid user name. Use lower-case letters, digits, '-' and '_', starting with a letter (for example m-3kf9a2).", name)
	}
	return nil
}
