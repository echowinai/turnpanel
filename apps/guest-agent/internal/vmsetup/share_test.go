//go:build unix

package vmsetup

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestShareTreeMakesEverythingGroupWritableAndSkipsProtectedFolders(t *testing.T) {
	old := syscall.Umask(0o022)
	defer syscall.Umask(old)
	root := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(root, "data", "traffic"), 0o755))
	must(os.WriteFile(filepath.Join(root, "data", "traffic", "snapshot.json"), []byte("{}"), 0o644))
	must(os.WriteFile(filepath.Join(root, "data", "refresh.sh"), []byte("#!/bin/sh\n"), 0o755))
	must(os.MkdirAll(filepath.Join(root, ".system", "quarantine"), 0o700))
	must(os.WriteFile(filepath.Join(root, ".system", "quarantine", "note"), []byte("x"), 0o600))
	must(os.MkdirAll(filepath.Join(root, "apps", "tracker", "node_modules", "react"), 0o755))
	must(os.WriteFile(filepath.Join(root, "apps", "tracker", "node_modules", "react", "index.js"), []byte(""), 0o644))
	must(os.Symlink("/etc/passwd", filepath.Join(root, "data", "link")))

	n, err := ShareTree(root, os.Getgid(), SharedSkip)
	if err != nil {
		t.Fatal(err)
	}
	if n == 0 {
		t.Error("nothing was changed")
	}
	mode := func(rel string) fs.FileMode {
		t.Helper()
		info, err := os.Lstat(filepath.Join(root, rel))
		must(err)
		return info.Mode()
	}
	for rel, want := range map[string]fs.FileMode{
		"data":                       fs.ModeDir | fs.ModeSetgid | 0o775,
		"data/traffic":               fs.ModeDir | fs.ModeSetgid | 0o775,
		"data/traffic/snapshot.json": 0o664,
		"data/refresh.sh":            0o775,
		".system":                    fs.ModeDir | 0o700,
		".system/quarantine/note":    0o600,
		"apps/tracker/node_modules/react/index.js": 0o644,
		"apps/tracker": fs.ModeDir | fs.ModeSetgid | 0o775,
	} {
		if got := mode(rel); got != want {
			t.Errorf("%s: mode %v, want %v", rel, got, want)
		}
	}
	if mode("data/link")&fs.ModeSymlink == 0 {
		t.Error("the link was replaced")
	}

	again, err := ShareTree(root, os.Getgid(), SharedSkip)
	if err != nil || again != 0 {
		t.Errorf("a second walk changed %d entries (%v); it should find nothing to do", again, err)
	}
}

func TestShareFolderSharesTheFolderItselfToo(t *testing.T) {
	root := filepath.Join(t.TempDir(), "unpacked")
	if err := os.MkdirAll(filepath.Join(root, "in"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ShareFolder(root, os.Getgid(), SharedSkip); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{root, filepath.Join(root, "in")} {
		info, _ := os.Stat(p)
		if info.Mode()&fs.ModeSetgid == 0 || info.Mode().Perm()&0o070 != 0o070 {
			t.Errorf("%s: %v", p, info.Mode())
		}
	}
}
