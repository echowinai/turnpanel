package agent

import (
	"os"
	"path/filepath"
	"testing"
)

func TestImportSharedProfileOnce(t *testing.T) {
	data, home, other := t.TempDir(), t.TempDir(), t.TempDir()
	check := func(to, want string) {
		t.Helper()
		got, err := copyProfile(data, to, os.Getuid(), os.Getgid())
		if err != nil || got != want {
			t.Fatalf("import: %s, %v, wanted %s", got, err, want)
		}
	}
	check(home, "missing")
	for _, path := range []string{"Local State", "Default/Cookies", "Default/Bookmarks", "Default/Cache/cache", "SingletonCookie"} {
		file := filepath.Join(data, "browser", path)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(path), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(other, filepath.Join(data, "browser", "external")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(other, ".config", "chromium"), 0700); err != nil {
		t.Fatal(err)
	}
	check(other, "existing")
	check(home, "imported")
	check(other, "claimed")
	for _, path := range []string{"Local State", "Default/Bookmarks", "Default/Cookies"} {
		for _, dir := range []string{filepath.Join(data, "browser"), filepath.Join(home, ".config", "chromium")} {
			b, err := os.ReadFile(filepath.Join(dir, path))
			if err != nil || string(b) != path {
				t.Errorf("missing %s: %v", path, err)
			}
		}
	}
	for _, path := range []string{"Default/Cache", "SingletonCookie", "external"} {
		if _, err := os.Lstat(filepath.Join(home, ".config", "chromium", path)); !os.IsNotExist(err) {
			t.Fatalf("copied %s", path)
		}
	}
}
