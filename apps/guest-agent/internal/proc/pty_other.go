//go:build unix && !linux && !darwin

package proc

import (
	"os"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

func openPty(users.Identity) (*os.File, *os.File, error) {
	return nil, nil, protocol.Errf(protocol.CodeNotImplemented, "terminals are not supported on this operating system")
}

func setWinsize(*os.File, uint16, uint16) error {
	return protocol.Errf(protocol.CodeNotImplemented, "terminals are not supported on this operating system")
}
