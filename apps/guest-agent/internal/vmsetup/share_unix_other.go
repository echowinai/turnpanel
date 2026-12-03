//go:build unix && !linux

package vmsetup

import (
	"io/fs"
	"syscall"
)

func groupOf(info fs.FileInfo) (int, bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return int(st.Gid), true
}
