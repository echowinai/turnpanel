//go:build unix

package fs

import (
	"os"
	"path/filepath"
	"syscall"
)

// Free checks the destination volume as the uploading member.
func (s *Service) Free(user, p string) (free uint64, err error) {
	err = s.as(user, p, func(real string) error {
		for {
			if _, err := os.Stat(real); err == nil {
				break
			}
			parent := filepath.Dir(real)
			if parent == real {
				break
			}
			real = parent
		}
		var st syscall.Statfs_t
		if err := syscall.Statfs(real, &st); err != nil {
			return mapErr(err)
		}
		free = uint64(st.Bavail) * uint64(st.Bsize)
		return nil
	})
	return
}
