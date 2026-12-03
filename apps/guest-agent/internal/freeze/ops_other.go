//go:build !linux

package freeze

import "errors"

// System has no freeze outside Linux; the agent offers it only in a VM.
type System struct{}

func (System) Sync() {}

func (System) Freeze(string) error { return errors.New("freezing a file system needs Linux") }

func (System) Thaw(string) error { return nil }
