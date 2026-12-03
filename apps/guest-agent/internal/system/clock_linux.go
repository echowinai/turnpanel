//go:build linux

package system

import (
	"syscall"
	"time"
)

// SetClock corrects the VM clock after the host wakes from sleep. It reports
// whether the clock was changed.
func SetClock(t time.Time) (bool, error) {
	tv := syscall.NsecToTimeval(t.UnixNano())
	if err := syscall.Settimeofday(&tv); err != nil {
		return false, err
	}
	return true, nil
}

// PowerOff syncs file systems and powers the VM off.
func PowerOff() error {
	syscall.Sync()
	return syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
}
