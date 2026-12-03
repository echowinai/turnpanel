//go:build linux

package freeze

import (
	"os"
	"syscall"
)

// The ioctls from linux/fs.h: _IOWR('X', 119, int) and _IOWR('X', 120, int).
const (
	fifreeze = 0xC0045877
	fithaw   = 0xC0045878
)

// System freezes for real with FIFREEZE and FITHAW on the mount point.
type System struct{}

func (System) Sync() { syscall.Sync() }

func (System) Freeze(path string) error { return ioctl(path, fifreeze) }

func (System) Thaw(path string) error { return ioctl(path, fithaw) }

func ioctl(path string, req uintptr) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), req, 0); errno != 0 {
		return &os.PathError{Op: "ioctl", Path: path, Err: errno}
	}
	return nil
}
