//go:build darwin

package proc

import (
	"os"
	"syscall"
	"unsafe"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

// These request numbers come from <sys/ttycom.h>; the syscall package does not export them.
const (
	tiocPtyGrant = 0x20007454
	tiocPtyUnlk  = 0x20007452
	tiocPtyGName = 0x40807453
)

func ioctl(f *os.File, req uintptr, arg unsafe.Pointer) error {
	rc, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var errno syscall.Errno
	if err := rc.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall(syscall.SYS_IOCTL, fd, req, uintptr(arg))
	}); err != nil {
		return err
	}
	if errno != 0 {
		return errno
	}
	return nil
}

func openPty(users.Identity) (master, slave *os.File, err error) {
	master, err = os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, nil, err
	}
	fail := func(err error) (*os.File, *os.File, error) {
		master.Close()
		return nil, nil, err
	}
	if err = ioctl(master, tiocPtyGrant, nil); err != nil {
		return fail(err)
	}
	if err = ioctl(master, tiocPtyUnlk, nil); err != nil {
		return fail(err)
	}
	var name [128]byte
	if err = ioctl(master, tiocPtyGName, unsafe.Pointer(&name[0])); err != nil {
		return fail(err)
	}
	n := 0
	for n < len(name) && name[n] != 0 {
		n++
	}
	slave, err = os.OpenFile(string(name[:n]), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return fail(err)
	}
	return master, slave, nil
}

type winsize struct{ rows, cols, x, y uint16 }

func setWinsize(master *os.File, cols, rows uint16) error {
	ws := winsize{rows: rows, cols: cols}
	return ioctl(master, syscall.TIOCSWINSZ, unsafe.Pointer(&ws))
}
