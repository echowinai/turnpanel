//go:build linux

package vmsetup

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

const watchMask = syscall.IN_CREATE | syscall.IN_MOVED_TO | syscall.IN_ONLYDIR | syscall.IN_EXCL_UNLINK

// WatchShared keeps the shared folders shared: it first shares what is already in each root, then
// shares every file or folder that appears in them afterwards, whoever makes it inside the space. A
// member's umask (022 by default) would otherwise leave what they make writable by them alone. Changes
// the host makes don't reach inotify; the server gives those their modes itself. It runs until the
// watch fails and logs through logf.
func WatchShared(roots []string, gid int, skip map[string]bool, logf func(string, ...any)) {
	fd, err := syscall.InotifyInit1(syscall.IN_CLOEXEC)
	if err != nil {
		logf("setup: can't watch the shared folders (%v); what members make there stays theirs alone", err)
		return
	}
	defer syscall.Close(fd)
	dirs := map[int32]string{}
	watch := func(dir string) {
		_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
			if err != nil || !d.IsDir() {
				return nil
			}
			if path != dir && skip[d.Name()] {
				return fs.SkipDir
			}
			wd, err := syscall.InotifyAddWatch(fd, path, watchMask)
			if err != nil {
				logf("setup: can't watch %s: %v", path, err)
				return fs.SkipDir
			}
			dirs[int32(wd)] = path
			return nil
		})
	}
	share := func(root string) {
		if n, err := ShareTree(root, gid, skip); err != nil {
			logf("setup: shared %d entries in %s; some could not be changed: %v", n, root, err)
		} else if n > 0 {
			logf("setup: shared %d entries in %s", n, root)
		}
	}
	for _, root := range roots {
		watch(root)
	}
	for _, root := range roots {
		share(root)
	}

	buf := make([]byte, 64*1024)
	for {
		n, err := syscall.Read(fd, buf)
		if err == syscall.EINTR {
			continue
		}
		if err != nil || n <= 0 {
			logf("setup: the watch on the shared folders ended: %v", err)
			return
		}
		for off := 0; off+syscall.SizeofInotifyEvent <= n; {
			ev := (*syscall.InotifyEvent)(unsafe.Pointer(&buf[off]))
			name := buf[off+syscall.SizeofInotifyEvent : off+syscall.SizeofInotifyEvent+int(ev.Len)]
			off += syscall.SizeofInotifyEvent + int(ev.Len)
			switch {
			case ev.Mask&syscall.IN_Q_OVERFLOW != 0:
				// Events were lost: look at everything again.
				for _, root := range roots {
					watch(root)
					share(root)
				}
			case ev.Mask&syscall.IN_IGNORED != 0:
				delete(dirs, ev.Wd)
			case ev.Mask&(syscall.IN_CREATE|syscall.IN_MOVED_TO) != 0:
				dir, ok := dirs[ev.Wd]
				if !ok {
					continue
				}
				path := filepath.Join(dir, cString(name))
				info, err := os.Lstat(path)
				if err != nil || info.Mode()&fs.ModeSymlink != 0 {
					continue
				}
				if info.IsDir() && skip[info.Name()] {
					continue
				}
				if _, err := shareEntry(path, gid); err != nil {
					logf("setup: can't share %s: %v", path, err)
				}
				if info.IsDir() {
					// Whatever landed in it before the watch did (mkdir -p, a folder moved in) too.
					watch(path)
					share(path)
				}
			}
		}
	}
}

func cString(b []byte) string {
	for i, c := range b {
		if c == 0 {
			return string(b[:i])
		}
	}
	return string(b)
}
