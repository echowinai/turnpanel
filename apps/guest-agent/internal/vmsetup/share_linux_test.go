//go:build linux

package vmsetup

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// aclRoot is a temporary folder ShareTree treats as /work, or a skip when its file system has no ACLs.
func aclRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := syscall.Setxattr(root, aclDefault, aclEntries(os.Getgid()), 0); err != nil {
		if errors.Is(err, syscall.EOPNOTSUPP) {
			t.Skipf("%s has no POSIX ACLs", root)
		}
		t.Fatal(err)
	}
	if err := syscall.Removexattr(root, aclDefault); err != nil {
		t.Fatal(err)
	}
	old := ACLRoots
	ACLRoots = []string{root}
	t.Cleanup(func() { ACLRoots = old })
	return root
}

func defaultACL(t *testing.T, path string) []byte {
	t.Helper()
	b := make([]byte, 256)
	n, err := syscall.Getxattr(path, aclDefault, b)
	if errors.Is(err, syscall.ENODATA) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return b[:n]
}

func TestShareTreeGivesFoldersInACLRootsTheSharedDefaultACL(t *testing.T) {
	old := syscall.Umask(0o022)
	defer syscall.Umask(old)
	root := aclRoot(t)
	gid := os.Getgid()
	// A checkout made before the fix: a member's umask left it writable by them alone.
	repo := filepath.Join(root, "longs-peak")
	for _, d := range []string{".git/objects/pack", "src"} {
		if err := os.MkdirAll(filepath.Join(repo, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(repo, "src", "main.go"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ShareTree(root, gid, SharedSkip); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"longs-peak", "longs-peak/.git", "longs-peak/.git/objects/pack", "longs-peak/src"} {
		if got := defaultACL(t, filepath.Join(root, d)); !bytes.Equal(got, aclEntries(gid)) {
			t.Errorf("%s: default ACL %x, want %x", d, got, aclEntries(gid))
		}
	}
	if info, _ := os.Stat(filepath.Join(repo, "src", "main.go")); info.Mode() != 0o664 {
		t.Errorf("main.go: %v", info.Mode())
	}
	again, err := ShareTree(root, gid, SharedSkip)
	if err != nil || again != 0 {
		t.Errorf("a second walk changed %d entries (%v); it should find nothing to do", again, err)
	}

	// What is made afterwards is group-writable whatever the umask, with no watch running, and a file its maker
	// asks to keep private (0600) is made private.
	pack := filepath.Join(repo, ".git", "objects", "pack")
	if err := os.WriteFile(filepath.Join(pack, "tmp_pack_x"), nil, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(pack, "sub"), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "key"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for rel, want := range map[string]fs.FileMode{
		".git/objects/pack/tmp_pack_x": 0o664,
		".git/objects/pack/sub":        fs.ModeDir | fs.ModeSetgid | 0o775,
		"key":                          0o600,
	} {
		info, err := os.Lstat(filepath.Join(repo, rel))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode() != want {
			t.Errorf("%s: mode %v, want %v", rel, info.Mode(), want)
		}
	}
	if got := defaultACL(t, filepath.Join(pack, "sub")); !bytes.Equal(got, aclEntries(gid)) {
		t.Errorf("a new folder didn't inherit the default ACL: %x", got)
	}

}

func TestShareTreeLeavesFoldersOutsideACLRootsWithoutACLs(t *testing.T) {
	aclRoot(t)
	other := t.TempDir()
	if err := os.Mkdir(filepath.Join(other, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ShareTree(other, os.Getgid(), SharedSkip); err != nil {
		t.Fatal(err)
	}
	if got := defaultACL(t, filepath.Join(other, "notes")); got != nil {
		t.Errorf("a folder outside ACLRoots got a default ACL: %x", got)
	}
}

func TestShareEntryNeverFollowsLinksOutOfTheSharedFolder(t *testing.T) {
	root := aclRoot(t)
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret")
	if err := os.Mkdir(secret, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(secret, "token"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// The entry itself is a link, and a folder above the entry is one (as if swapped in during the walk).
	if err := os.Symlink(secret, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{filepath.Join(root, "link"), filepath.Join(root, "link", "token")} {
		did, err := shareEntry(p, os.Getgid())
		if did || err != nil {
			t.Errorf("%s: changed %v (%v); a link must be left alone", p, did, err)
		}
	}
	if _, err := ShareTree(root, os.Getgid(), SharedSkip); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]fs.FileMode{secret: fs.ModeDir | 0o700, filepath.Join(secret, "token"): 0o600} {
		info, _ := os.Lstat(p)
		if info.Mode() != want {
			t.Errorf("%s outside the shared folder became %v", p, info.Mode())
		}
	}
	if got := defaultACL(t, secret); got != nil {
		t.Errorf("the folder outside got a default ACL: %x", got)
	}
}

// A repository cloned, fetched and committed to with the usual umask stays writable by the group in every
// folder and every file git means to change again (its objects and packs are read-only by design, and are only
// ever replaced, which needs the folder alone).
func TestGitInAnACLRootLeavesTheRepositoryGroupWritable(t *testing.T) {
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git")
	}
	old := syscall.Umask(0o022)
	defer syscall.Umask(old)
	root := aclRoot(t)
	if _, err := ShareTree(root, os.Getgid(), SharedSkip); err != nil {
		t.Fatal(err)
	}
	if _, err := ensureDefaultACL(root, os.Getgid()); err != nil {
		t.Fatal(err)
	}
	run := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command(git, args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null",
			"GIT_AUTHOR_NAME=Ana Example", "GIT_AUTHOR_EMAIL=ana@example.com",
			"GIT_COMMITTER_NAME=Ana Example", "GIT_COMMITTER_EMAIL=ana@example.com")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
		}
	}
	upstream := filepath.Join(t.TempDir(), "upstream")
	run(t.TempDir(), "init", "-q", "-b", "main", upstream)
	if err := os.WriteFile(filepath.Join(upstream, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(upstream, "add", ".")
	run(upstream, "commit", "-q", "-m", "first")
	run(root, "clone", "-q", upstream, "longs-peak")
	repo := filepath.Join(root, "longs-peak")
	if err := os.WriteFile(filepath.Join(upstream, "NOTES.md"), []byte("more\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(upstream, "add", ".")
	run(upstream, "commit", "-q", "-m", "second")
	run(repo, "pull", "-q", "--ff-only")
	// As an editor or a shell redirect makes a file: asking for 0666 and leaving the rest to the umask.
	if err := os.WriteFile(filepath.Join(repo, "CHANGES.md"), []byte("x\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	run(repo, "add", ".")
	run(repo, "commit", "-q", "-m", "third")
	run(repo, "gc", "-q")

	_ = filepath.WalkDir(repo, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			t.Fatal(err)
		}
		info, _ := d.Info()
		rel, _ := filepath.Rel(repo, p)
		switch {
		case d.Type()&fs.ModeSymlink != 0:
		case d.IsDir():
			if info.Mode().Perm()&0o070 != 0o070 {
				t.Errorf("%s: folder %v isn't group-writable", rel, info.Mode())
			}
		case strings.HasPrefix(rel, ".git/objects/"):
			if info.Mode().Perm()&0o040 == 0 {
				t.Errorf("%s: object %v isn't group-readable", rel, info.Mode())
			}
		default:
			if info.Mode().Perm()&0o060 != 0o060 {
				t.Errorf("%s: file %v isn't group-writable", rel, info.Mode())
			}
		}
		return nil
	})
}
