package fs

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

func newRoot(t *testing.T) (root string, m *HostMapper) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"space", "work", "home/m-abc"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return root, &HostMapper{Root: root}
}

func TestMapsTheThreeRoots(t *testing.T) {
	root, m := newRoot(t)
	cases := map[string]string{
		"/space":                 "space",
		"/space/memory/a.md":     "space/memory/a.md",
		"/work/x":                "work/x",
		"/home/m-abc/.config/y":  "home/m-abc/.config/y",
		"/space/./a/../b":        "space/b",
		"/space//double//slash/": "space/double/slash",
	}
	for in, want := range cases {
		got, err := m.Resolve(in)
		if err != nil || got != filepath.Join(root, want) {
			t.Errorf("%s: got %q, %v; want %q", in, got, err, want)
		}
	}
}

func TestRefusesPathsOutsideTheRoots(t *testing.T) {
	_, m := newRoot(t)
	for _, p := range []string{
		"/", "/etc/passwd", "/tmp", "/home", "/home/", "/home/../etc", "/space/../etc/passwd",
		"/space/../../..", "/work/../space/../../x", "/home/M-ABC",
		"/spacex", "relative/path", "", "space/x",
	} {
		if got, err := m.Resolve(p); err == nil {
			t.Errorf("%q should be refused, mapped to %q", p, got)
		}
	}
}

func TestRefusesSymlinkEscapes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs privileges on Windows")
	}
	root, m := newRoot(t)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Symlink(outside, filepath.Join(root, "space", "dirlink")))
	must(os.Symlink(filepath.Join(outside, "secret"), filepath.Join(root, "space", "filelink")))
	must(os.Symlink(filepath.Join(outside, "missing"), filepath.Join(root, "space", "dangling")))
	must(os.Symlink("../work", filepath.Join(root, "space", "inside")))

	for _, p := range []string{
		"/space/dirlink", "/space/dirlink/secret", "/space/dirlink/new-file",
		"/space/filelink", "/space/dangling",
	} {
		if got, err := m.Resolve(p); err == nil {
			t.Errorf("%q should be refused, mapped to %q", p, got)
		}
	}
	// A link that stays inside this space's own folders is harmless.
	if _, err := m.Resolve("/space/inside"); err != nil {
		t.Errorf("a symlink within the root should resolve: %v", err)
	}
}

func TestNonexistentTargetsInsideTheRootAreAllowed(t *testing.T) {
	_, m := newRoot(t)
	if _, err := m.Resolve("/work/new/deeper/file.txt"); err != nil {
		t.Fatal(err)
	}
}

func TestServiceWritesReadsAndConfines(t *testing.T) {
	_, m := newRoot(t)
	svc := &Service{Paths: m, Users: &users.Host{HomeRoot: ""}}
	if err := svc.Write("m-abc", "/work/notes/a.txt", []byte("hello"), WriteOptions{MakeDirs: true, Truncate: true}); err != nil {
		t.Fatal(err)
	}
	data, eof, err := svc.Read("m-abc", "/work/notes/a.txt", 0, 0)
	if err != nil || string(data) != "hello" || !eof {
		t.Fatalf("read: %q %v %v", data, eof, err)
	}
	entries, err := svc.List("m-abc", "/work/notes")
	if err != nil || len(entries) != 1 || entries[0].Name != "a.txt" || entries[0].Size != 5 {
		t.Fatalf("list: %+v %v", entries, err)
	}
	if err := svc.Rename("m-abc", "/work/notes/a.txt", "/work/notes/b.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Stat("m-abc", "/work/notes/a.txt", false); err == nil || !strings.Contains(err.Error(), "not_found") {
		t.Fatalf("old name should be gone: %v", err)
	}
	if err := svc.Rename("m-abc", "/work/notes/b.txt", "/etc/b.txt"); err == nil {
		t.Fatal("rename out of the space must be refused")
	}
	if err := svc.Delete("m-abc", "/work/notes", true); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Read("m-abc", "/etc/passwd", 0, 0); err == nil {
		t.Fatal("read outside must be refused")
	}
}

func TestSpaceDirMapsSlashSpaceToAnotherFolder(t *testing.T) {
	root, _ := newRoot(t)
	folder, _ := filepath.EvalSymlinks(t.TempDir())
	m := &HostMapper{Root: root, SpaceDir: folder}
	got, err := m.Resolve("/space/notes/a.md")
	if err != nil || got != filepath.Join(folder, "notes/a.md") {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := m.Resolve("/space/../etc"); err == nil {
		t.Fatal("must still refuse escapes")
	}
}

func TestGrantedFoldersAreReachableAtMnt(t *testing.T) {
	root, m := newRoot(t)
	shared, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	m.Shares = []Share{{Name: "docs", Path: shared, ReadOnly: true}, {Name: "notes", Path: shared}}
	got, err := m.Resolve("/mnt/docs/a/b.txt")
	if err != nil || got != filepath.Join(shared, "a", "b.txt") {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := m.Resolve("/mnt/other/x"); err == nil {
		t.Error("an ungranted folder name must be refused")
	}
	if _, err := m.Resolve("/mnt/docs/../../etc"); err == nil {
		t.Error("escaping a share must be refused")
	}
	if err := m.CheckWrite("/mnt/docs/a"); err == nil || !strings.Contains(err.Error(), "read-only") {
		t.Errorf("a read-only share must refuse writes, got %v", err)
	}
	if err := m.CheckWrite("/mnt/notes/a"); err != nil {
		t.Errorf("a read-write share allows writes, got %v", err)
	}
	if err := m.CheckWrite("/work/a"); err != nil {
		t.Errorf("work is writable, got %v", err)
	}
	_ = root
}

func TestStatCanFollowFolderLinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs privileges on Windows")
	}
	root, m := newRoot(t)
	svc := &Service{Paths: m, Users: &users.Host{}}
	if err := os.Symlink("../space", filepath.Join(root, "work", "output")); err != nil {
		t.Fatal(err)
	}
	link, err := svc.Stat("m-abc", "/work/output", false)
	if err != nil || !link.IsLink || link.IsDir {
		t.Fatalf("stat of the link: %+v %v", link, err)
	}
	target, err := svc.Stat("m-abc", "/work/output", true)
	if err != nil || !target.IsDir || target.IsLink {
		t.Fatalf("stat of the target: %+v %v", target, err)
	}
	if _, err := svc.Stat("m-abc", "/work/gone", true); err == nil || !strings.Contains(err.Error(), "not_found") {
		t.Fatalf("missing path should be reported as not found: %v", err)
	}
}
