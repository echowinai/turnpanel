//go:build unix

package fs

import (
	"os"
	"path"
	"path/filepath"
	"testing"
)

// inside maps a VM path into a temporary folder standing in for the VM's root.
type inside struct{ root string }

func (m inside) Resolve(vmPath string) (string, error) {
	if !path.IsAbs(vmPath) {
		return "", notAbsolute(vmPath)
	}
	return filepath.Join(m.root, path.Clean(vmPath)), nil
}

func rootRig(t *testing.T) (*RootFiles, string) {
	t.Helper()
	vm := tempDir(t)
	for _, d := range []string{"data", "work", "home/m-ada", "etc"} {
		mkdir(t, vm, d, 0o755)
	}
	return &RootFiles{Paths: inside{vm}, Areas: []string{"/data", "/work", "/home"}, Chown: os.Lchown}, vm
}

func TestRootPathsStayInTheAreasAndAreAbsoluteAndClean(t *testing.T) {
	r, _ := rootRig(t)
	for p, want := range map[string]string{
		"data/a":       "invalid_input",
		"/data/../etc": "invalid_input",
		"/data/a/":     "invalid_input",
		"/data//a":     "invalid_input",
		"/data/./a":    "invalid_input",
		"/":            "forbidden",
		"/etc/passwd":  "forbidden",
		"/database":    "forbidden",
		"/data":        "forbidden",
		"/work":        "forbidden",
		"/space/notes": "forbidden", // not among this rig's areas
		"/home":        "forbidden",
	} {
		if err := r.Remove(p); code(err) != want {
			t.Errorf("remove %s: %v, want %s", p, err, want)
		}
		if err := r.Move(p, "/data/x"); code(err) != want {
			t.Errorf("move from %s: %v, want %s", p, err, want)
		}
		if err := r.Move("/data/x", p); code(err) != want {
			t.Errorf("move to %s: %v, want %s", p, err, want)
		}
	}
	// fs.exists may look at an area itself, but not outside them.
	if ok, err := r.Exists("/data"); err != nil || !ok {
		t.Errorf("exists /data: %v %v", ok, err)
	}
	if _, err := r.Exists("/etc"); code(err) != "forbidden" {
		t.Errorf("exists /etc: %v", err)
	}
	if _, err := r.Exists("/"); code(err) != "forbidden" {
		t.Errorf("exists /: %v", err)
	}
	if _, err := r.Exists("/work/../etc"); code(err) != "invalid_input" {
		t.Errorf("exists /work/../etc: %v", err)
	}
	if DefaultRootAreas[0] != "/data" || len((&RootFiles{}).areas()) != 4 {
		t.Errorf("default areas %v", DefaultRootAreas)
	}
}

func TestRootExistsSeesDanglingLinksAndMissingPaths(t *testing.T) {
	r, vm := rootRig(t)
	put(t, vm, "data/report.txt", "q3", 0o600)
	link(t, vm, "data/gone", "/data/nowhere")
	for p, want := range map[string]bool{
		"/data/report.txt":       true,
		"/data/gone":             true,
		"/data/missing":          false,
		"/data/missing/deeper":   false,
		"/data/report.txt/below": false,
	} {
		if ok, err := r.Exists(p); err != nil || ok != want {
			t.Errorf("%s: %v %v, want %v", p, ok, err, want)
		}
	}
}

func TestRootMoveMakesFoldersKeepsModesAndNeverReplaces(t *testing.T) {
	r, vm := rootRig(t)
	mkdir(t, vm, "data/.turnpanel-restore-r1", 0o700)
	put(t, vm, "data/.turnpanel-restore-r1/notes.md", "private", 0o600)
	mkdir(t, vm, "home/m-ada", 0o2750)

	if err := r.Move("/data/.turnpanel-restore-r1/notes.md", "/home/m-ada/projects/old/notes.md"); err != nil {
		t.Fatal(err)
	}
	moved := filepath.Join(vm, "home/m-ada/projects/old/notes.md")
	if got, _ := os.ReadFile(moved); string(got) != "private" {
		t.Fatalf("moved contents %q", got)
	}
	if info, _ := os.Lstat(moved); info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", info.Mode())
	}
	// Made folders take the mode (setgid too, where this system lets the test set it) of the one they are made in.
	home, _ := os.Lstat(filepath.Join(vm, "home/m-ada"))
	want := home.Mode() & (os.ModePerm | os.ModeSetgid)
	if want&os.ModePerm != 0o750 {
		t.Fatalf("home mode %v", home.Mode())
	}
	for _, d := range []string{"home/m-ada/projects", "home/m-ada/projects/old"} {
		info, err := os.Lstat(filepath.Join(vm, d))
		if err != nil || !info.IsDir() || info.Mode()&(os.ModePerm|os.ModeSetgid) != want {
			t.Errorf("%s: %v %v", d, info, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(vm, "data/.turnpanel-restore-r1/notes.md")); !os.IsNotExist(err) {
		t.Error("the source should be gone")
	}

	// Never over what is there, a file or a folder.
	put(t, vm, "data/a.txt", "a", 0o644)
	put(t, vm, "data/b.txt", "b", 0o644)
	if err := r.Move("/data/a.txt", "/data/b.txt"); code(err) != "invalid_input" {
		t.Fatalf("over a file: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(vm, "data/b.txt")); string(got) != "b" {
		t.Fatal("b.txt was replaced")
	}
	mkdir(t, vm, "data/empty", 0o755)
	if err := r.Move("/data/a.txt", "/data/empty"); code(err) != "invalid_input" {
		t.Fatalf("over a folder: %v", err)
	}
	if err := r.Move("/data/missing", "/data/c.txt"); code(err) != "not_found" {
		t.Fatalf("missing source: %v", err)
	}
	mkdir(t, vm, "data/app", 0o755)
	if err := r.Move("/data/app", "/data/app/inner"); code(err) != "invalid_input" {
		t.Fatalf("into itself: %v", err)
	}
	if err := r.Move("/data/a.txt", "/data/b.txt/c"); code(err) != "invalid_input" {
		t.Fatalf("a file in the way: %v", err)
	}

	// A folder moves whole; a link moves as a link, dangling or not.
	put(t, vm, "data/app/src/main.go", "package main", 0o644)
	if err := r.Move("/data/app", "/work/app"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(vm, "work/app/src/main.go")); err != nil {
		t.Fatal(err)
	}
	link(t, vm, "data/gone", "/data/nowhere")
	if err := r.Move("/data/gone", "/data/kept"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.Readlink(filepath.Join(vm, "data/kept")); got != "/data/nowhere" {
		t.Fatalf("link %q", got)
	}
}

func TestRootMoveAndRemoveRefuseLinkedFolders(t *testing.T) {
	r, vm := rootRig(t)
	put(t, vm, "etc/passwd", "root:x:0:0", 0o644)
	put(t, vm, "data/x.txt", "x", 0o644)
	// A member's link to somewhere else: root must not follow it.
	link(t, vm, "work/shortcut", filepath.Join(vm, "etc"))
	if err := r.Move("/data/x.txt", "/work/shortcut/passwd2"); code(err) != "forbidden" {
		t.Fatalf("move through a link: %v", err)
	}
	if err := r.Move("/data/x.txt", "/work/shortcut/new/passwd2"); code(err) != "forbidden" {
		t.Fatalf("move through a link into a new folder: %v", err)
	}
	if err := r.Remove("/work/shortcut/passwd"); code(err) != "forbidden" {
		t.Fatalf("remove through a link: %v", err)
	}
	if _, err := r.Exists("/work/shortcut/passwd"); code(err) != "forbidden" {
		t.Fatalf("exists through a link: %v", err)
	}
	if _, err := os.Stat(filepath.Join(vm, "etc/passwd")); err != nil {
		t.Fatal("passwd should still be there")
	}
	if _, err := os.Lstat(filepath.Join(vm, "etc/new")); !os.IsNotExist(err) {
		t.Fatal("no folder should be made through the link")
	}
	// The link itself is the last part: it is removed, never followed.
	if err := r.Remove("/work/shortcut"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(vm, "etc/passwd")); err != nil {
		t.Fatal("removing the link must leave what it pointed at")
	}
}

func TestRootRemoveTakesTreesAndIgnoresMissing(t *testing.T) {
	r, vm := rootRig(t)
	put(t, vm, "data/.turnpanel-restore-r1/app/src/file", "x", 0o400)
	link(t, vm, "data/.turnpanel-restore-r1/app/out", filepath.Join(vm, "etc"))
	put(t, vm, "etc/hosts", "127.0.0.1 localhost", 0o644)
	if err := r.Remove("/data/.turnpanel-restore-r1"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(vm, "data/.turnpanel-restore-r1")); !os.IsNotExist(err) {
		t.Fatal("the tree should be gone")
	}
	if _, err := os.Lstat(filepath.Join(vm, "data")); err != nil {
		t.Fatal("the area stays")
	}
	if _, err := os.Stat(filepath.Join(vm, "etc/hosts")); err != nil {
		t.Fatal("a link in the tree is removed, not followed")
	}
	if err := r.Remove("/data/never-there"); err != nil {
		t.Fatalf("missing: %v", err)
	}
}
