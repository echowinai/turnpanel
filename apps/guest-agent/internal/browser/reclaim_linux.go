//go:build linux

package browser

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// A lost session must not launch a second Chromium against a live profile: Chromium forwards to
// the first process and exits, leaving the new DevTools pipe without a browser. Reclaim only the
// dedicated profile's process, verified against its live command line and user, never just a PID.
func (m *Manager) reclaimBrowser() error {
	lock, err := os.Readlink(filepath.Join(m.cfg.ProfileDir, "SingletonLock"))
	if err != nil {
		return nil
	}
	at := strings.LastIndex(lock, "-")
	if at < 0 {
		return nil
	}
	pid, err := strconv.Atoi(lock[at+1:])
	if err != nil || pid <= 1 {
		return nil
	}
	cred, err := credential(m.cfg.User)
	if err != nil {
		return err
	}
	uid := uint32(os.Getuid())
	if cred != nil {
		uid = cred.Uid
	}
	args := processArgs(pid, uid)
	if !hasArg(args, "--user-data-dir="+m.cfg.ProfileDir) || !hasArg(args, "--remote-debugging-pipe") {
		return nil
	}
	for _, arg := range args {
		if strings.HasPrefix(arg, "--type=") {
			return nil
		}
	}
	m.cfg.Log("browser: reclaiming the stale browser for this profile (pid %d)", pid)
	if err := endOrphan(pid); err != nil {
		return err
	}
	// The orphan may have left its display alive too. Its lock alone is insufficient evidence.
	displayPID, err := os.ReadFile("/tmp/.X" + strings.TrimPrefix(m.cfg.Display, ":") + "-lock")
	if err == nil {
		pid, _ := strconv.Atoi(strings.TrimSpace(string(displayPID)))
		args := processArgs(pid, uid)
		if len(args) > 1 && filepath.Base(args[0]) == filepath.Base(m.cfg.Xvfb) && hasArg(args, m.cfg.Display) {
			return endOrphan(pid)
		}
	}
	return nil
}

func processArgs(pid int, uid uint32) []string {
	if pid <= 1 {
		return nil
	}
	dir := fmt.Sprintf("/proc/%d", pid)
	st, err := os.Stat(dir)
	if err != nil || st.Sys().(*syscall.Stat_t).Uid != uid {
		return nil
	}
	b, err := os.ReadFile(filepath.Join(dir, "cmdline"))
	if err != nil {
		return nil
	}
	return strings.Split(strings.TrimRight(string(b), "\x00"), "\x00")
}

func hasArg(args []string, want string) bool {
	for _, arg := range args {
		if arg == want {
			return true
		}
	}
	return false
}

func endOrphan(pid int) error {
	signal := func(sig syscall.Signal) {
		if pgid, err := syscall.Getpgid(pid); err == nil && pgid == pid {
			_ = syscall.Kill(-pid, sig)
		} else {
			_ = syscall.Kill(pid, sig)
		}
	}
	gone := func() bool {
		b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if os.IsNotExist(err) {
			return true
		}
		// A zombie has released the profile and display, but may await its parent's wait call.
		end := strings.LastIndex(string(b), ") ")
		return end >= 0 && len(b) > end+2 && b[end+2] == 'Z'
	}
	signal(syscall.SIGTERM)
	deadline := time.Now().Add(2 * time.Second)
	for !gone() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if gone() {
		return nil
	}
	signal(syscall.SIGKILL)
	deadline = time.Now().Add(time.Second)
	for !gone() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !gone() {
		return fmt.Errorf("the stale browser process %d could not be stopped", pid)
	}
	return nil
}
