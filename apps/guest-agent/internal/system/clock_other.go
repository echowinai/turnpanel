//go:build !linux

package system

import (
	"errors"
	"time"
)

// SetClock does nothing off Linux: in host mode the machine's own clock is
// right and the agent must not touch it.
func SetClock(time.Time) (bool, error) { return false, nil }

func PowerOff() error { return errors.New("power off is only available in a Linux VM") }
