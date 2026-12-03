//go:build linux

package browser

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestReclaimsOnlyTheDedicatedProfilesOrphan(t *testing.T) {
	dir := t.TempDir()
	cfg := fakeConfig(t, os.DevNull)
	cfg.ProfileDir = dir
	// The long-running process stands in for Chromium with its own group and profile lock.
	start := func(profile string) *exec.Cmd {
		c := exec.Command("/bin/sh", "-c", "while :; do sleep 1; done", "--user-data-dir="+profile, "--remote-debugging-pipe")
		c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		wait(t, "the orphan command line", func() bool {
			return hasArg(processArgs(c.Process.Pid, uint32(os.Getuid())), "--user-data-dir="+profile)
		})
		t.Cleanup(func() { _ = syscall.Kill(-c.Process.Pid, syscall.SIGKILL); _ = c.Wait() })
		return c
	}
	other := start(filepath.Join(dir, "other"))
	lock := filepath.Join(dir, "SingletonLock")
	if err := os.Symlink("host-"+strconv.Itoa(other.Process.Pid), lock); err != nil {
		t.Fatal(err)
	}
	m := NewManager(cfg)
	if err := m.reclaimBrowser(); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(other.Process.Pid, 0); err != nil {
		t.Fatal("killed another profile's browser")
	}
	_ = os.Remove(lock)
	orphan := start(dir)
	if err := os.Symlink("host-"+strconv.Itoa(orphan.Process.Pid), lock); err != nil {
		t.Fatal(err)
	}
	if err := m.reclaimBrowser(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = orphan.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("orphan still holds the profile")
	}
}
