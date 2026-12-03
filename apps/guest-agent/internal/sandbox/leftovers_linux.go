//go:build linux

package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The helper starts a space only when the server found nothing of it to take over, so anything of that space still
// running then is an earlier run nobody supervises any more: its helper was killed before it could end it.
// Seen on a TurnPanel Server 2026-11-12: four guest agents of one container space and three VMs of one VM space,
// each holding its memory, its processes and (the guest agents) about 100,000 inotify watches, until the
// service account ran out of them and the server crashed.

// leftoverWait is how long an ended leftover gets to go before the new run starts anyway. Tests shorten it.
var leftoverWait = 5 * time.Second

// endCgroupLeftovers ends every process in a space's cgroup before its container starts there, and returns how many
// there were. cgroup.kill takes the whole cgroup at once; a kernel without it (before 5.14) gets each process killed.
func endCgroupLeftovers(dir string, kill func(pid int)) int {
	pids := cgroupProcs(dir)
	if len(pids) == 0 {
		return 0
	}
	if !writeExisting(filepath.Join(dir, "cgroup.kill"), "1") {
		for _, pid := range pids {
			kill(pid)
		}
	}
	waitUntil(func() bool { return len(cgroupProcs(dir)) == 0 })
	return len(pids)
}

// writeExisting writes to a file that must already be there, as cgroupfs files are: a kernel without one says so.
func writeExisting(path, value string) bool {
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return false
	}
	_, err = f.WriteString(value)
	return errors.Join(err, f.Close()) == nil
}

func cgroupProcs(dir string) []int {
	b, err := os.ReadFile(filepath.Join(dir, "cgroup.procs"))
	if err != nil {
		return nil
	}
	var pids []int
	for _, f := range strings.Fields(string(b)) {
		if pid, err := strconv.Atoi(f); err == nil {
			pids = append(pids, pid)
		}
	}
	return pids
}

// endVMMLeftovers ends every turnpanel-vmm already running this VM's config before a new one starts on the same
// disks, and returns how many there were. VMs have no cgroup of their own, so they are found by their command line:
// exactly `<vmm> <config>`, as vmmStage starts them.
func endVMMLeftovers(procRoot, vmm, configPath string, signal func(pid int, sig syscall.Signal)) int {
	pids := vmmsRunning(procRoot, vmm, configPath)
	if len(pids) == 0 {
		return 0
	}
	// SIGTERM first, so a VM gets the chance to power off cleanly; then SIGKILL.
	for _, pid := range pids {
		signal(pid, syscall.SIGTERM)
	}
	if !waitUntil(func() bool { return len(vmmsRunning(procRoot, vmm, configPath)) == 0 }) {
		for _, pid := range vmmsRunning(procRoot, vmm, configPath) {
			signal(pid, syscall.SIGKILL)
		}
		waitUntil(func() bool { return len(vmmsRunning(procRoot, vmm, configPath)) == 0 })
	}
	return len(pids)
}

func vmmsRunning(procRoot, vmm, configPath string) []int {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	want := []string{vmm, configPath}
	self := os.Getpid()
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == self {
			continue
		}
		b, err := os.ReadFile(filepath.Join(procRoot, e.Name(), "cmdline"))
		if err != nil || len(b) == 0 {
			continue
		}
		if slices.Equal(strings.Split(strings.TrimSuffix(string(b), "\x00"), "\x00"), want) && !isZombie(procRoot, pid) {
			pids = append(pids, pid)
		}
	}
	return pids
}

// isZombie: a process that has ended but not been reaped still has its command line for a moment.
func isZombie(procRoot string, pid int) bool {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	// The state follows the command name, which is in parentheses and may itself hold spaces or parentheses.
	s := string(b)
	i := strings.LastIndexByte(s, ')')
	return i >= 0 && i+2 < len(s) && s[i+2] == 'Z'
}

// waitUntil polls done for up to leftoverWait and says whether it came true.
func waitUntil(done func() bool) bool {
	deadline := time.Now().Add(leftoverWait)
	for !done() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
	return true
}
