//go:build linux

package sandbox

import (
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

// A plain folder stands in for the space's cgroup; "the kernel" empties cgroup.procs when the kill lands.
func fakeCgroup(t *testing.T, procs string, withKill bool) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "cgroup.procs"), []byte(procs), 0o644); err != nil {
		t.Fatal(err)
	}
	if withKill {
		if err := os.WriteFile(filepath.Join(dir, "cgroup.kill"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestAContainerStartEndsWhatAnEarlierRunLeftInItsCgroup(t *testing.T) {
	dir := fakeCgroup(t, "959154\n3522668\n196114\n", true)
	// A folder can't empty its cgroup.procs when cgroup.kill is written, so don't wait the full grace for it.
	defer func(w time.Duration) { leftoverWait = w }(leftoverWait)
	leftoverWait = 50 * time.Millisecond
	kills := 0
	n := endCgroupLeftovers(dir, func(int) { kills++ })
	if got, _ := os.ReadFile(filepath.Join(dir, "cgroup.kill")); string(got) != "1" {
		t.Fatalf("cgroup.kill holds %q", got)
	}
	if n != 3 || kills != 0 {
		t.Fatalf("ended %d with %d single kills; want 3 through cgroup.kill alone", n, kills)
	}
}

func TestWithoutCgroupKillEachLeftoverIsKilled(t *testing.T) {
	dir := fakeCgroup(t, "11\n12\n", false)
	var killed []int
	n := endCgroupLeftovers(dir, func(pid int) {
		killed = append(killed, pid)
		if len(killed) == 2 {
			_ = os.WriteFile(filepath.Join(dir, "cgroup.procs"), nil, 0o644)
		}
	})
	if n != 2 || len(killed) != 2 || killed[0] != 11 || killed[1] != 12 {
		t.Fatalf("ended %d, killed %v", n, killed)
	}
	if _, err := os.Stat(filepath.Join(dir, "cgroup.kill")); err == nil {
		t.Fatal("made a cgroup.kill the kernel doesn't have")
	}
}

func TestAnEmptyCgroupIsLeftAlone(t *testing.T) {
	dir := fakeCgroup(t, "", true)
	if n := endCgroupLeftovers(dir, func(int) { t.Fatal("killed something") }); n != 0 {
		t.Fatalf("ended %d", n)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "cgroup.kill")); len(got) != 0 {
		t.Fatalf("wrote %q to cgroup.kill", got)
	}
}

// A fake /proc: one folder per pid with its command line and its state.
func fakeProc(t *testing.T, procs map[int][]string) string {
	t.Helper()
	root := t.TempDir()
	for pid, argv := range procs {
		dir := filepath.Join(root, strconv.Itoa(pid))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		var cmdline []byte
		for _, a := range argv {
			cmdline = append(append(cmdline, a...), 0)
		}
		if err := os.WriteFile(filepath.Join(dir, "cmdline"), cmdline, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(strconv.Itoa(pid)+" (libkrun VM) S 1 2 3"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

const (
	testVMM    = "/opt/turnpanel/bin/turnpanel-vmm"
	testConfig = "/var/lib/turnpanel/spaces/spc_a/run/vm.json"
)

func TestAVMStartEndsEarlierVMsOfTheSameSpaceOnly(t *testing.T) {
	root := fakeProc(t, map[int][]string{
		1624:   {testVMM, testConfig},
		241656: {testVMM, testConfig},
		// Another space's VM, the helper that started an earlier VM, and a process merely mentioning the path.
		841173: {testVMM, "/var/lib/turnpanel/spaces/spc_b/run/vm.json"},
		840988: {"/opt/turnpanel/bin/turnpanel-sandbox", "vmm", testVMM, testConfig},
		5:      {"less", testConfig},
	})
	signals := map[int][]syscall.Signal{}
	n := endVMMLeftovers(root, testVMM, testConfig, func(pid int, sig syscall.Signal) {
		signals[pid] = append(signals[pid], sig)
		// A VM that gets SIGTERM powers off.
		_ = os.RemoveAll(filepath.Join(root, strconv.Itoa(pid)))
	})
	if n != 2 {
		t.Fatalf("ended %d", n)
	}
	for _, pid := range []int{1624, 241656} {
		if s := signals[pid]; len(s) != 1 || s[0] != syscall.SIGTERM {
			t.Errorf("pid %d got %v; want SIGTERM alone", pid, s)
		}
	}
	if len(signals) != 2 {
		t.Errorf("signalled %v", signals)
	}
}

func TestAnEarlierVMThatIgnoresSIGTERMIsKilled(t *testing.T) {
	if testing.Short() {
		t.Skip("waits out the grace period")
	}
	root := fakeProc(t, map[int][]string{1624: {testVMM, testConfig}})
	var got []syscall.Signal
	n := endVMMLeftovers(root, testVMM, testConfig, func(pid int, sig syscall.Signal) {
		got = append(got, sig)
		if sig == syscall.SIGKILL {
			_ = os.RemoveAll(filepath.Join(root, strconv.Itoa(pid)))
		}
	})
	if n != 1 || len(got) != 2 || got[0] != syscall.SIGTERM || got[1] != syscall.SIGKILL {
		t.Fatalf("ended %d with %v", n, got)
	}
}

func TestAZombieVMIsNotEndedAgain(t *testing.T) {
	root := fakeProc(t, map[int][]string{1624: {testVMM, testConfig}})
	if err := os.WriteFile(filepath.Join(root, "1624", "stat"), []byte("1624 (libkrun VM) Z 1 2 3"), 0o644); err != nil {
		t.Fatal(err)
	}
	if n := endVMMLeftovers(root, testVMM, testConfig, func(int, syscall.Signal) { t.Fatal("signalled a zombie") }); n != 0 {
		t.Fatalf("ended %d", n)
	}
}
