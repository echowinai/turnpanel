//go:build linux

package sandbox

import (
	"os"
	"path/filepath"
	"testing"
)

// A plain folder stands in for cgroupfs: what matters is what is written to which file, children first.
func TestReleasingTheCgroupsTurnsOffWhatIsOnInSpacesThenTheService(t *testing.T) {
	root := t.TempDir()
	spaces := filepath.Join(root, "spaces")
	if err := os.MkdirAll(filepath.Join(spaces, "spc_a"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{root, spaces} {
		if err := os.WriteFile(filepath.Join(dir, "cgroup.subtree_control"), []byte("cpu memory pids\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := releaseCgroupsAt(root); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{root, spaces} {
		got, _ := os.ReadFile(filepath.Join(dir, "cgroup.subtree_control"))
		if string(got) != "-cpu -memory -pids" {
			t.Errorf("%s: wrote %q", dir, got)
		}
	}
}

func TestReleasingTheCgroupsLeavesAServiceWithoutContainersAlone(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "cgroup.subtree_control")
	if err := os.WriteFile(file, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := releaseCgroupsAt(root); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(file); len(got) != 0 {
		t.Errorf("wrote %q to a cgroup with nothing on", got)
	}
}

func TestCleanupCgroupRepeatedly(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "spc_example")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := cleanupCgroupAt(dir); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("process group still there: %v", err)
	}
}
