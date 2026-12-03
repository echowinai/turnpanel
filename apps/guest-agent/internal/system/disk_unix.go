//go:build unix

package system

import "syscall"

func readDisk(path string) Used {
	if path == "" {
		path = "/"
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return Used{}
	}
	// Field widths differ between Linux and macOS, hence the conversions.
	bsize := uint64(st.Bsize)
	total := uint64(st.Blocks) * bsize
	free := uint64(st.Bavail) * bsize
	if free > total {
		free = total
	}
	return Used{Used: total - free, Total: total}
}

func separateWorkDisk(path string) *Used {
	if path == "" {
		path = "/"
	}
	var data, work syscall.Stat_t
	if syscall.Stat(path, &data) != nil || syscall.Stat("/work", &work) != nil || data.Dev == work.Dev {
		return nil
	}
	used := readDisk("/work")
	return &used
}
