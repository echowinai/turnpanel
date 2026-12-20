//go:build unix

package fs

import (
	"archive/tar"
	"bytes"
	"errors"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

func tempDir(t *testing.T) string {
	t.Helper()
	// Short, so a socket path fits in sun_path.
	dir, err := os.MkdirTemp("", "pk")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	return dir
}

func put(t *testing.T, root, rel, content string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
}

func mkdir(t *testing.T, root, rel string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
}

func link(t *testing.T, root, rel, target string) {
	t.Helper()
	if err := os.Symlink(target, filepath.Join(root, rel)); err != nil {
		t.Fatal(err)
	}
}

func packTar(t *testing.T, root string, o PackOptions, userName, groupName func(int) string) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := Pack(root, o, &buf, userName, groupName); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func headers(t *testing.T, archive []byte) map[string]*tar.Header {
	t.Helper()
	out := map[string]*tar.Header{}
	tr := tar.NewReader(bytes.NewReader(archive))
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return out
		}
		if err != nil {
			t.Fatal(err)
		}
		out[h.Name] = h
	}
}

func names(hs map[string]*tar.Header) []string {
	var out []string
	for n := range hs {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func code(err error) string {
	var pe *protocol.Error
	if errors.As(err, &pe) {
		return pe.Code
	}
	return ""
}

// tarOf builds an archive by hand, for inputs Pack would never make.
func tarOf(t *testing.T, hs ...*tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, h := range hs {
		if h.Typeflag == tar.TypeReg {
			h.Size = int64(len(h.Linkname))
			content := h.Linkname
			h.Linkname = ""
			if err := tw.WriteHeader(h); err != nil {
				t.Fatal(err)
			}
			_, _ = tw.Write([]byte(content))
			continue
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPackNamesOwnersAndKeepsModesAndLinks(t *testing.T) {
	base := tempDir(t)
	root := filepath.Join(base, "work")
	put(t, base, "outside.txt", "not in the space", 0o644)
	put(t, root, "tools/run.sh", "#!/bin/sh\n", 0o755)
	put(t, root, "notes.txt", "hello", 0o640)
	mkdir(t, root, "shared", 0o775|fs.ModeSetgid)
	mkdir(t, root, "empty", 0o750)
	link(t, root, "up", "../outside.txt")
	link(t, root, "abs", "/srv/elsewhere/data")
	link(t, root, "tools/again", "run.sh")
	// A hard link is stored as a second regular file.
	if err := os.Link(filepath.Join(root, "notes.txt"), filepath.Join(root, "notes-copy.txt")); err != nil {
		t.Fatal(err)
	}
	me := os.Getuid()
	userName := func(id int) string {
		if id == me {
			return "m-ada"
		}
		return ""
	}
	groupName := func(int) string { return "space" }
	hs := headers(t, packTar(t, root, PackOptions{}, userName, groupName))

	want := []string{"abs", "empty/", "notes-copy.txt", "notes.txt", "shared/", "tools/", "tools/again", "tools/run.sh", "up"}
	if got := names(hs); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("entries %v, want %v", got, want)
	}
	for _, h := range hs {
		if h.Uname != "m-ada" || h.Gname != "space" || h.Uid != me {
			t.Errorf("%s: owner %q:%q uid %d", h.Name, h.Uname, h.Gname, h.Uid)
		}
	}
	if h := hs["tools/run.sh"]; h.FileInfo().Mode().Perm() != 0o755 || h.Typeflag != tar.TypeReg {
		t.Errorf("run.sh mode %v", h.FileInfo().Mode())
	}
	if h := hs["notes.txt"]; h.FileInfo().Mode().Perm() != 0o640 || h.Size != 5 {
		t.Errorf("notes.txt %v size %d", h.FileInfo().Mode(), h.Size)
	}
	if h := hs["notes-copy.txt"]; h.Typeflag != tar.TypeReg || h.Size != 5 {
		t.Errorf("hard link should be a regular file: %+v", h)
	}
	if m := hs["shared/"].FileInfo().Mode(); m&fs.ModeSetgid == 0 || m.Perm() != 0o775 {
		t.Errorf("shared mode %v", m)
	}
	for name, target := range map[string]string{"up": "../outside.txt", "abs": "/srv/elsewhere/data", "tools/again": "run.sh"} {
		if h := hs[name]; h.Typeflag != tar.TypeSymlink || h.Linkname != target || h.Size != 0 {
			t.Errorf("%s should stay a link to %s: %+v", name, target, h)
		}
	}
}

func TestPackLeavesOutPatternsRebuildablesAndSpecialFiles(t *testing.T) {
	root := tempDir(t)
	put(t, root, "app/node_modules/left/index.js", "x", 0o644)
	put(t, root, "app/web/.next/cache.bin", "x", 0o644)
	put(t, root, ".turbo/log", "x", 0o644)
	put(t, root, "py/__pycache__/m.pyc", "x", 0o644)
	put(t, root, "py/env/pyvenv.cfg", "home = /usr/bin", 0o644)
	put(t, root, "py/env/bin/python", "x", 0o755)
	put(t, root, "py/main.py", "print()", 0o644)
	put(t, root, "rust/Cargo.toml", "[package]", 0o644)
	put(t, root, "rust/target/debug/app", "x", 0o755)
	put(t, root, "other/target/kept.txt", "x", 0o644)
	put(t, root, "deep/a/dist/out.js", "x", 0o644)
	put(t, root, "dist", "a file named like the folder pattern", 0o644)
	put(t, root, ".cache/c", "x", 0o644)
	put(t, root, "sub/.cache/c", "x", 0o644)
	put(t, root, "top.log", "x", 0o644)
	put(t, root, "sub/inner.log", "x", 0o644)
	put(t, root, "sub/x/scratch.tmp", "x", 0o644)
	put(t, root, "keep.txt", "x", 0o644)
	if err := syscall.Mkfifo(filepath.Join(root, "pipe"), 0o644); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", filepath.Join(root, "s.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	o := PackOptions{Exclude: []string{"**/dist/", ".cache/", "*.log", "**/*.tmp"}, LeaveOutRebuildable: true}
	got := names(headers(t, packTar(t, root, o, nil, nil)))
	want := []string{
		"app/", "app/web/", "deep/", "deep/a/", "dist", "keep.txt", "other/", "other/target/", "other/target/kept.txt",
		"py/", "py/main.py", "rust/", "rust/Cargo.toml", "sub/", "sub/.cache/", "sub/.cache/c", "sub/inner.log", "sub/x/",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("entries\n %v\nwant\n %v", got, want)
	}

	// Off, the rebuildable folders come along; sockets and pipes never do.
	got = names(headers(t, packTar(t, root, PackOptions{}, nil, nil)))
	joined := "," + strings.Join(got, ",") + ","
	for _, n := range []string{"app/node_modules/left/index.js", "py/env/pyvenv.cfg", "rust/target/debug/app", ".turbo/log", "py/__pycache__/m.pyc", ".cache/c"} {
		if !strings.Contains(joined, ","+n+",") {
			t.Errorf("%s missing without exclusions", n)
		}
	}
	if strings.Contains(joined, "pipe") || strings.Contains(joined, "s.sock") {
		t.Errorf("special files packed: %v", got)
	}
}

func TestMeasureCountsWhatPackWouldCarry(t *testing.T) {
	root := tempDir(t)
	put(t, root, "a.txt", "12345", 0o644)
	put(t, root, "dir/b.txt", "123", 0o644)
	put(t, root, "node_modules/pkg/index.js", "1234567", 0o644)
	put(t, root, "rust/Cargo.toml", "12", 0o644)
	put(t, root, "rust/target/x", "1234567890", 0o644)
	put(t, root, "skip/big", "123456789012345", 0o644)
	link(t, root, "l", "a.txt")
	link(t, root, "node_modules/.bin", "pkg/index.js")
	if err := syscall.Mkfifo(filepath.Join(root, "pipe"), 0o644); err != nil {
		t.Fatal(err)
	}
	m, err := Measure(root, PackOptions{Exclude: []string{"skip/"}, LeaveOutRebuildable: true})
	if err != nil {
		t.Fatal(err)
	}
	if (m != Measurement{Files: 3, Bytes: 10, RebuildableBytes: 17, Links: 1}) {
		t.Fatalf("on: %+v", m)
	}
	m, _ = Measure(root, PackOptions{Exclude: []string{"skip/"}})
	if (m != Measurement{Files: 5, Bytes: 27, RebuildableBytes: 17, Links: 2}) {
		t.Fatalf("off: %+v", m)
	}
	if _, err := Measure(filepath.Join(root, "nope"), PackOptions{}); code(err) != protocol.CodeNotFound {
		t.Fatalf("missing root: %v", err)
	}
	if _, err := Measure(root, PackOptions{Exclude: []string{"[bad"}}); code(err) != protocol.CodeInvalidInput {
		t.Fatalf("bad pattern: %v", err)
	}
}

type chownCall struct{ uid, gid int }

func TestRoundTripInOddPiecesGivesFilesToTheNamedUsers(t *testing.T) {
	base := tempDir(t)
	src, dst := filepath.Join(base, "src"), filepath.Join(base, "dst")
	put(t, src, "bin/tool", "#!/bin/sh\necho hi\n", 0o750)
	put(t, src, "doc.txt", "plain", 0o604)
	mkdir(t, src, "shared", 0o770|fs.ModeSetgid)
	mkdir(t, src, "empty", 0o700)
	big := bytes.Repeat([]byte("0123456789abcdef"), (3*MaxChunk)/16+77)
	put(t, src, "big.bin", string(big), 0o644)
	link(t, src, "bin/latest", "tool")
	link(t, src, "away", "/srv/elsewhere")
	when := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
	if err := os.Chtimes(filepath.Join(src, "doc.txt"), when, when); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(src, "shared"), when, when); err != nil {
		t.Fatal(err)
	}

	me := os.Getuid()
	calls := map[string]chownCall{}
	tr := &Transfers{
		Paths: Direct{}, IdleTTL: time.Minute,
		UserName: func(id int) string {
			if id == me {
				return "m-ada"
			}
			return ""
		},
		Unpack: UnpackOptions{
			Chown: func(p string, uid, gid int) error {
				rel, _ := filepath.Rel(dst, p)
				calls[rel] = chownCall{uid, gid}
				return nil
			},
			LookupUser: func(name string) (int, int, bool) {
				if name == "m-ada" {
					return 4242, 4343, true
				}
				return 0, 0, false
			},
		},
	}
	id, err := tr.StartPack(src, PackOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var archive []byte
	pieces := 0
	for {
		b, eof, err := tr.NextPiece(id)
		if err != nil {
			t.Fatal(err)
		}
		if len(b) > MaxChunk {
			t.Fatalf("a piece of %d bytes", len(b))
		}
		archive = append(archive, b...)
		pieces++
		if eof {
			break
		}
	}
	if pieces < 4 {
		t.Fatalf("expected the tar in several pieces, got %d", pieces)
	}
	if tr.Len() != 0 {
		t.Fatal("the pack session should end with the eof piece")
	}
	if _, _, err := tr.NextPiece(id); code(err) != protocol.CodeNotFound {
		t.Fatalf("after eof: %v", err)
	}

	uid, err := tr.StartUnpack(dst)
	if err != nil {
		t.Fatal(err)
	}
	sizes := []int{1, 7, 511, 513, 100003, MaxChunk, 3}
	var counts *UnpackCounts
	for i, off := 0, 0; ; i++ {
		n := min(sizes[i%len(sizes)], len(archive)-off)
		piece := archive[off : off+n]
		off += n
		counts, err = tr.Feed(uid, piece, off == len(archive))
		if err != nil {
			t.Fatal(err)
		}
		if off == len(archive) {
			break
		}
		if counts != nil {
			t.Fatal("counts only come with eof")
		}
	}
	if counts == nil || *counts != (UnpackCounts{Files: 3, Dirs: 3, Links: 2}) {
		t.Fatalf("counts %+v", counts)
	}

	if got, _ := os.ReadFile(filepath.Join(dst, "big.bin")); !bytes.Equal(got, big) {
		t.Fatal("big.bin differs")
	}
	for rel, want := range map[string]os.FileMode{"bin/tool": 0o750, "doc.txt": 0o604, "shared": 0o770 | fs.ModeSetgid | fs.ModeDir, "empty": 0o700 | fs.ModeDir} {
		info, err := os.Lstat(filepath.Join(dst, rel))
		if err != nil || info.Mode() != want {
			t.Errorf("%s: mode %v, want %v (%v)", rel, info.Mode(), want, err)
		}
	}
	for rel, target := range map[string]string{"bin/latest": "tool", "away": "/srv/elsewhere"} {
		if got, err := os.Readlink(filepath.Join(dst, rel)); err != nil || got != target {
			t.Errorf("%s: link %q %v", rel, got, err)
		}
	}
	for _, rel := range []string{"doc.txt", "shared"} {
		if info, _ := os.Stat(filepath.Join(dst, rel)); !info.ModTime().Equal(when) {
			t.Errorf("%s: time %v", rel, info.ModTime())
		}
	}
	for _, rel := range []string{"bin", "bin/tool", "bin/latest", "doc.txt", "shared", "empty", "big.bin", "away"} {
		if calls[rel] != (chownCall{4242, 4343}) {
			t.Errorf("%s owner %+v, want the user named m-ada", rel, calls[rel])
		}
	}
}

func TestUnpackGivesUnknownUsersFilesToRootAndSkipsSpecialFiles(t *testing.T) {
	dst := tempDir(t)
	calls := map[string]chownCall{}
	o := UnpackOptions{
		Chown: func(p string, uid, gid int) error {
			calls[filepath.Base(p)] = chownCall{uid, gid}
			return nil
		},
		LookupUser: func(name string) (int, int, bool) { return 7, 8, name == "m-ben" },
	}
	archive := tarOf(t,
		&tar.Header{Name: "ghost.txt", Typeflag: tar.TypeReg, Mode: 0o644, Uname: "m-ghost", Uid: 1234, Gid: 1234, Linkname: "boo"},
		&tar.Header{Name: "ben.txt", Typeflag: tar.TypeReg, Mode: 0o644, Uname: "m-ben", Uid: 99, Gid: 99, Linkname: "hi"},
		&tar.Header{Name: "fifo", Typeflag: tar.TypeFifo, Mode: 0o644},
		&tar.Header{Name: "dev", Typeflag: tar.TypeChar, Mode: 0o644, Devmajor: 1, Devminor: 3},
	)
	c, err := Unpack(dst, bytes.NewReader(archive), o)
	if err != nil {
		t.Fatal(err)
	}
	if c != (UnpackCounts{Files: 2}) {
		t.Fatalf("%+v", c)
	}
	if calls["ghost.txt"] != (chownCall{0, 0}) || calls["ben.txt"] != (chownCall{7, 8}) {
		t.Fatalf("owners %+v", calls)
	}
	for _, n := range []string{"fifo", "dev"} {
		if _, err := os.Lstat(filepath.Join(dst, n)); err == nil {
			t.Errorf("%s should be skipped", n)
		}
	}
}

func TestUnpackRefusesEscapesAndNeverWritesThroughLinks(t *testing.T) {
	for _, name := range []string{"../evil", "a/../../evil", "/etc/evil"} {
		dst := filepath.Join(tempDir(t), "dst")
		archive := tarOf(t, &tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o644, Linkname: "x"})
		if _, err := Unpack(dst, bytes.NewReader(archive), UnpackOptions{}); code(err) != protocol.CodeInvalidInput {
			t.Errorf("%s: %v", name, err)
		}
		if _, err := os.Stat(filepath.Join(filepath.Dir(dst), "evil")); err == nil {
			t.Errorf("%s was written outside the root", name)
		}
	}

	base := tempDir(t)
	dst, outside := filepath.Join(base, "dst"), filepath.Join(base, "outside")
	put(t, outside, "target.txt", "original", 0o644)
	mkdir(t, dst, ".", 0o755)
	link(t, dst, "dir", outside)
	link(t, dst, "file", filepath.Join(outside, "target.txt"))

	// A folder on the way that is a link is refused.
	archive := tarOf(t, &tar.Header{Name: "dir/new.txt", Typeflag: tar.TypeReg, Mode: 0o644, Linkname: "x"})
	if _, err := Unpack(dst, bytes.NewReader(archive), UnpackOptions{}); code(err) != protocol.CodeInvalidInput {
		t.Fatalf("write through a link: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "new.txt")); err == nil {
		t.Fatal("a file was written through the link")
	}
	// A link the archive itself made first is refused the same way.
	archive = tarOf(t,
		&tar.Header{Name: "sneaky", Typeflag: tar.TypeSymlink, Linkname: outside},
		&tar.Header{Name: "sneaky/new.txt", Typeflag: tar.TypeReg, Mode: 0o644, Linkname: "x"},
	)
	if _, err := Unpack(dst, bytes.NewReader(archive), UnpackOptions{}); code(err) != protocol.CodeInvalidInput {
		t.Fatalf("write through the archive's own link: %v", err)
	}
	// A hard link to something outside is refused.
	archive = tarOf(t, &tar.Header{Name: "hard", Typeflag: tar.TypeLink, Linkname: "../outside/target.txt"})
	if _, err := Unpack(dst, bytes.NewReader(archive), UnpackOptions{}); code(err) != protocol.CodeInvalidInput {
		t.Fatalf("hard link out: %v", err)
	}
	// A link at the entry's own path is replaced, not followed.
	archive = tarOf(t, &tar.Header{Name: "file", Typeflag: tar.TypeReg, Mode: 0o600, Linkname: "new"})
	if _, err := Unpack(dst, bytes.NewReader(archive), UnpackOptions{}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(outside, "target.txt")); string(got) != "original" {
		t.Fatal("the link's target was overwritten")
	}
	if info, _ := os.Lstat(filepath.Join(dst, "file")); !info.Mode().IsRegular() {
		t.Fatal("the link should have been replaced by the file")
	}
}

func TestTransferSessionsLimitsCancelAndIdle(t *testing.T) {
	root := tempDir(t)
	put(t, root, "a.txt", "a", 0o644)
	tr := &Transfers{Paths: Direct{}, IdleTTL: time.Minute}

	if _, err := tr.StartPack(filepath.Join(root, "missing"), PackOptions{}); code(err) != protocol.CodeNotFound {
		t.Fatalf("missing root: %v", err)
	}
	id, err := tr.StartPack(root, PackOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := tr.Cancel(id); err != nil {
		t.Fatal(err)
	}
	if _, _, err := tr.NextPiece(id); code(err) != protocol.CodeNotFound {
		t.Fatalf("after cancel: %v", err)
	}

	uid, err := tr.StartUnpack(filepath.Join(root, "new", "dst"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tr.Feed(uid, make([]byte, MaxChunk+1), false); code(err) != protocol.CodeInvalidInput {
		t.Fatalf("oversized piece: %v", err)
	}
	if _, err := tr.Feed(uid, make([]byte, 1024), false); err != nil {
		t.Fatal(err) // zero blocks are a valid end of archive
	}
	// Garbage after a valid archive's end is read and ignored.
	if c, err := tr.Feed(uid, []byte("trailing"), true); err != nil || *c != (UnpackCounts{}) {
		t.Fatalf("%+v %v", c, err)
	}

	// An extraction error comes back from the next call and ends the session.
	uid, _ = tr.StartUnpack(filepath.Join(root, "dst2"))
	bad := tarOf(t, &tar.Header{Name: "../x", Typeflag: tar.TypeReg, Mode: 0o644, Linkname: "x"})
	_, err = tr.Feed(uid, bad, false)
	if err == nil {
		_, err = tr.Feed(uid, []byte{0}, false)
	}
	if code(err) != protocol.CodeInvalidInput {
		t.Fatalf("bad entry: %v", err)
	}
	if _, err := tr.Feed(uid, nil, true); code(err) != protocol.CodeNotFound {
		t.Fatalf("the session should be gone: %v", err)
	}

	idle := &Transfers{Paths: Direct{}, IdleTTL: 20 * time.Millisecond}
	if _, err := idle.StartPack(root, PackOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := idle.StartUnpack(filepath.Join(root, "dst3")); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for idle.Len() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if idle.Len() != 0 {
		t.Fatal("idle sessions should be dropped")
	}
}

func TestShareRunsOnlyUnderWorkAndSpace(t *testing.T) {
	for p, want := range map[string]bool{
		"/work": true, "/work/": true, "/work/a/b": true, "/space": true, "/space/apps": true,
		"/workshop": false, "/home/m-ada": false, "/": false, "/spacex": false,
	} {
		if underShared(p) != want {
			t.Errorf("%s: %v", p, !want)
		}
	}
}

func TestMatchExclude(t *testing.T) {
	cases := []struct {
		pattern, rel string
		dir, want    bool
	}{
		{"**/node_modules/", "node_modules", true, true},
		{"**/node_modules/", "a/b/node_modules", true, true},
		{"**/node_modules/", "a/node_modules", false, false},
		{"**/node_modules/", "a/xnode_modules", true, false},
		{".cache/", ".cache", true, true},
		{".cache/", "a/.cache", true, false},
		{"*.log", "x.log", false, true},
		{"*.log", "a/x.log", false, false},
		{"**/*.log", "a/x.log", false, true},
		{"build/out", "build/out", false, true},
	}
	for _, c := range cases {
		if got := matchExclude(c.pattern, c.rel, c.dir); got != c.want {
			t.Errorf("%q vs %q (dir %v): %v", c.pattern, c.rel, c.dir, got)
		}
	}
}

func TestCancelDuringUnpack(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	root := tempDir(t)
	tr := &Transfers{Paths: Direct{}, Unpack: UnpackOptions{Chown: func(string, int, int) error { close(entered); <-release; return nil }}}
	id, err := tr.StartUnpack(root)
	if err != nil {
		t.Fatal(err)
	}
	data := tarOf(t, &tar.Header{Name: "story", Typeflag: tar.TypeReg})
	feed := make(chan error, 1)
	go func() { _, err := tr.Feed(id, data, true); feed <- err }()
	<-entered
	done := make(chan error, 1)
	go func() { done <- tr.Cancel(id) }()
	select {
	case err := <-done:
		if err != nil || tr.Len() != 0 {
			t.Fatalf("cancel: %v", err)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("cancel blocked behind the active feed")
	}
	_, busy := tr.StartUnpack(root)
	close(release)
	if code(busy) != protocol.CodeBusy {
		t.Fatalf("overlapping writer: %v", busy)
	}
	if err := <-feed; err == nil {
		t.Fatal("cancelled writer reported success")
	}
	tr.Unpack = UnpackOptions{}
	retry, err := tr.StartUnpack(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tr.Feed(retry, tarOf(t, &tar.Header{Name: "story", Typeflag: tar.TypeReg, Mode: 0600}), true); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(filepath.Join(root, "story"))
	if err != nil || st.Mode().Perm() != 0600 {
		t.Fatalf("retry mode: %v %v", st, err)
	}
}
