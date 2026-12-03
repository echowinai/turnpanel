//go:build !linux

package vmsetup

import (
	"io/fs"
	"os"
)

// shareEntry puts one file or folder in the group with group read and write (and search, or execute when
// the owner may execute). Folders also get the setgid bit. Spaces run Linux; this is for building elsewhere.
func shareEntry(path string, gid int) (bool, error) {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&fs.ModeSymlink != 0 {
		return false, err
	}
	did := false
	if g, ok := groupOf(info); ok && g != gid {
		if err := os.Lchown(path, -1, gid); err != nil {
			return false, err
		}
		did = true
	}
	mode := info.Mode()
	want := mode | 0o060
	if mode.IsDir() {
		want |= 0o010 | fs.ModeSetgid
	} else if mode&0o100 != 0 {
		want |= 0o010
	}
	if want != mode || did {
		if err := os.Chmod(path, want&(fs.ModePerm|fs.ModeSetgid|fs.ModeSticky)); err != nil {
			return did, err
		}
		did = true
	}
	return did, nil
}
