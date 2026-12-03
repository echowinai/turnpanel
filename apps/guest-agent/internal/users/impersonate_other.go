//go:build !linux

package users

import "github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"

// Do is only meaningful in a Linux VM; VM mode never runs elsewhere.
func (v *VM) Do(string, func() error) error {
	return protocol.Errf(protocol.CodeNotImplemented, "acting as another user needs Linux")
}
