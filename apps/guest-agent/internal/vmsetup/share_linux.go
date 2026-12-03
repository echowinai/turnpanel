//go:build linux

package vmsetup

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// oPath is O_PATH, which package syscall doesn't name.
const oPath = 0x200000

// shareEntry puts one file or folder in the group with group read and write (and search, or execute when
// the owner may execute). Folders also get the setgid bit, so what is made in them stays in the group, and
// in ACLRoots the shared default ACL, so what is made in them is group-writable whatever the maker's umask.
//
// The agent runs as root and members can change these folders while it works, so the entry is opened once
// without following links and changed through that handle, and only when the handle still names the path
// asked for: a link swapped in (for the entry or any folder above it) leaves it alone instead of sending the
// change outside the shared folder.
func shareEntry(path string, gid int) (bool, error) {
	fd, err := syscall.Open(path, oPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ELOOP) {
			return false, nil
		}
		return false, &os.PathError{Op: "open", Path: path, Err: err}
	}
	defer syscall.Close(fd)
	handle := fmt.Sprintf("/proc/self/fd/%d", fd)
	abs, err := filepath.Abs(path)
	if err != nil {
		return false, err
	}
	now, err := os.Readlink(handle)
	if err != nil {
		return false, err
	}
	if now != abs {
		return false, nil
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return false, &os.PathError{Op: "stat", Path: path, Err: err}
	}
	typ := st.Mode & syscall.S_IFMT
	if typ == syscall.S_IFLNK {
		return false, nil
	}
	dir := typ == syscall.S_IFDIR
	did := false
	if int(st.Gid) != gid {
		if err := syscall.Chown(handle, -1, gid); err != nil {
			return false, &os.PathError{Op: "chown", Path: path, Err: err}
		}
		did = true
	}
	mode := st.Mode & 0o7777
	want := mode | 0o060
	if dir {
		want |= 0o010 | syscall.S_ISGID
	} else if mode&0o100 != 0 {
		want |= 0o010
	}
	// A chown can clear setgid and setuid, so the mode goes on after it; setuid is never kept.
	if want != mode || did {
		err := syscall.Chmod(handle, want&^syscall.S_ISUID)
		// A host that refuses setgid (see dataFolders) still gets the folder group-writable.
		if errors.Is(err, syscall.EPERM) && want&syscall.S_ISGID != 0 && mode&syscall.S_ISGID == 0 {
			err = syscall.Chmod(handle, want&^(syscall.S_ISUID|syscall.S_ISGID))
		}
		if err != nil {
			return did, &os.PathError{Op: "chmod", Path: path, Err: err}
		}
		did = true
	}
	if dir && aclApplies(path) {
		set, err := ensureDefaultACL(handle, gid)
		if err != nil {
			return did, &os.PathError{Op: "setfacl", Path: path, Err: err}
		}
		did = did || set
	}
	return did, nil
}

// POSIX ACL tags and the version of Linux's extended attribute format for them (linux/posix_acl_xattr.h).
const (
	aclVersion  = 2
	aclUserObj  = 0x01
	aclGroupObj = 0x04
	aclGroup    = 0x08
	aclMask     = 0x10
	aclOther    = 0x20
	aclNoID     = 0xffffffff
	aclDefault  = "system.posix_acl_default"
)

// aclEntries is the default ACL every folder in ACLRoots gets: `setfacl -d -m u::rwx,g::rwx,g:space:rwx,m::rwx,o::rx`.
// With a default ACL the kernel ignores the umask for what is made in the folder: a new file gets the mode its
// maker asked for (0666 for most, so group read and write; 0600 stays private), a new folder gets the same ACL,
// and the named `space` entry reaches every member even where the file's own group is another one. The
// entries are in the order the kernel wants them: by tag, then by id.
func aclEntries(gid int) []byte {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.LittleEndian, uint32(aclVersion))
	for _, e := range []struct {
		tag  uint16
		perm uint16
		id   uint32
	}{
		{aclUserObj, 7, aclNoID},
		{aclGroupObj, 7, aclNoID},
		{aclGroup, 7, uint32(gid)},
		{aclMask, 7, aclNoID},
		{aclOther, 5, aclNoID},
	} {
		_ = binary.Write(&b, binary.LittleEndian, e)
	}
	return b.Bytes()
}

// ensureDefaultACL gives a folder the shared default ACL unless it already has it. A file system without ACLs
// is left as it is: the setgid bit and the watch still keep what is made there shared.
func ensureDefaultACL(path string, gid int) (bool, error) {
	want := aclEntries(gid)
	have := make([]byte, 256)
	if n, err := syscall.Getxattr(path, aclDefault, have); err == nil && bytes.Equal(have[:n], want) {
		return false, nil
	} else if errors.Is(err, syscall.EOPNOTSUPP) {
		return false, nil
	}
	if err := syscall.Setxattr(path, aclDefault, want, 0); err != nil {
		if errors.Is(err, syscall.EOPNOTSUPP) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}
