//go:build linux

package vmsetup

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestWatchSharedSharesWhatAppearsLater(t *testing.T) {
	old := syscall.Umask(0o022)
	defer syscall.Umask(old)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "before.txt"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	go WatchShared([]string{root}, os.Getgid(), SharedSkip, t.Logf)

	wait := func(rel string, want fs.FileMode) {
		t.Helper()
		var got fs.FileMode
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
			if info, err := os.Lstat(filepath.Join(root, rel)); err == nil {
				if got = info.Mode(); got == want {
					return
				}
			}
		}
		t.Errorf("%s: mode %v, want %v", rel, got, want)
	}
	wait("before.txt", 0o664)

	if err := os.MkdirAll(filepath.Join(root, "data", "traffic"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "data", "traffic", "snapshot.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	wait("data", fs.ModeDir|fs.ModeSetgid|0o775)
	wait("data/traffic", fs.ModeDir|fs.ModeSetgid|0o775)
	wait("data/traffic/snapshot.json", 0o664)

	// A folder made elsewhere and moved in, as an atomic replace or an unpack does.
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "pkg", "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "pkg", "bin", "run"), nil, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(outside, "pkg"), filepath.Join(root, "pkg")); err != nil {
		t.Fatal(err)
	}
	wait("pkg/bin/run", 0o775)

	if err := os.MkdirAll(filepath.Join(root, "node_modules", "x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "node_modules", "x", "i.js"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if info, err := os.Lstat(filepath.Join(root, "node_modules", "x", "i.js")); err != nil || info.Mode() != 0o644 {
		t.Errorf("node_modules was changed: %v %v", info.Mode(), err)
	}
}
