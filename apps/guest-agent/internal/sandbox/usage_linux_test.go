package sandbox

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestDiskUsageCountsHardLinksOnce(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "original")
	if err := os.WriteFile(file, make([]byte, 65536), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(file, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	var want int64
	for _, path := range []string{root, file} {
		var st syscall.Stat_t
		if err := syscall.Stat(path, &st); err != nil {
			t.Fatal(err)
		}
		want += st.Blocks * 512
	}
	if got := diskUsage(root); got != want {
		t.Fatalf("usage %d, want %d", got, want)
	}
}
