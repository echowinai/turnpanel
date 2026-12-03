package users

import (
	"runtime"
	"syscall"
	"unsafe"
)

// setGroups sets the calling thread's supplementary groups. The raw system call is per thread, like
// fsuid, which is what is wanted here (syscall.Setgroups would change every thread).
func setGroups(gids []uint32) error {
	var p unsafe.Pointer
	if len(gids) > 0 {
		p = unsafe.Pointer(&gids[0])
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_SETGROUPS, uintptr(len(gids)), uintptr(p), 0); e != 0 {
		return e
	}
	return nil
}

// Do runs fn with the calling thread's file-system uid/gid set to the member's,
// so Linux permissions apply to file operations without forking a helper per
// request. fsuid is per thread, which is why the goroutine is locked to it.
func (v *VM) Do(name string, fn func() error) error {
	id, err := v.Lookup(name)
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	// If restoring root fails the thread must never serve another goroutine as
	// the member; leaving it locked makes the runtime discard it on return.
	// The shared `space` group is how members write /work and /space, so the file system calls need it too.
	if err := setGroups(id.Groups); err != nil {
		return err
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_SETFSGID, uintptr(id.GID), 0, 0); e != 0 {
		_ = setGroups(nil)
		return e
	}
	if _, _, e := syscall.RawSyscall(syscall.SYS_SETFSUID, uintptr(id.UID), 0, 0); e != 0 {
		return e
	}
	err = fn()
	_, _, e1 := syscall.RawSyscall(syscall.SYS_SETFSUID, 0, 0, 0)
	_, _, e2 := syscall.RawSyscall(syscall.SYS_SETFSGID, 0, 0, 0)
	e3 := setGroups(nil)
	if e1 == 0 && e2 == 0 && e3 == nil {
		runtime.UnlockOSThread()
	}
	return err
}
