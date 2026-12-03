// Package children runs commands with os/exec in a way that the PID 1 reaper
// (proc.Reaper) leaves alone. When the agent is PID 1 the reaper collects
// zombies so orphans do not pile up; if it collected a child that an exec.Cmd
// is about to wait for, that Wait would fail with ECHILD ("waitid: no child
// processes"). So every exec.Cmd the agent runs goes through Start and Wait
// here, which record its pid as owned, and the reaper skips owned pids.
package children

import (
	"bytes"
	"errors"
	"os/exec"
	"sync"
)

var (
	// starting is held for reading across cmd.Start and for writing by the
	// reaper while it picks zombies, so a child that exits before its pid is
	// recorded is never taken for an orphan.
	starting sync.RWMutex

	mu    sync.Mutex
	owned = map[int]int{}
)

// Start starts cmd and records its pid as owned until Wait.
func Start(cmd *exec.Cmd) error {
	starting.RLock()
	defer starting.RUnlock()
	if err := cmd.Start(); err != nil {
		return err
	}
	mu.Lock()
	owned[cmd.Process.Pid]++
	mu.Unlock()
	return nil
}

// Wait waits for a cmd started with Start and forgets its pid.
func Wait(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return cmd.Wait()
	}
	pid := cmd.Process.Pid
	defer func() {
		mu.Lock()
		if owned[pid]--; owned[pid] <= 0 {
			delete(owned, pid)
		}
		mu.Unlock()
	}()
	return cmd.Wait()
}

// Run is cmd.Run through Start and Wait.
func Run(cmd *exec.Cmd) error {
	if err := Start(cmd); err != nil {
		return err
	}
	return Wait(cmd)
}

// CombinedOutput is cmd.CombinedOutput through Start and Wait.
func CombinedOutput(cmd *exec.Cmd) ([]byte, error) {
	if cmd.Stdout != nil || cmd.Stderr != nil {
		return nil, errors.New("children: Stdout or Stderr already set")
	}
	var b bytes.Buffer
	cmd.Stdout, cmd.Stderr = &b, &b
	err := Run(cmd)
	return b.Bytes(), err
}

// Hold stops new commands from starting until release is called, and reports
// whether a pid belongs to a command started here. The reaper holds it while
// it decides which zombies to collect.
func Hold() (isOwned func(pid int) bool, release func()) {
	starting.Lock()
	return func(pid int) bool {
			mu.Lock()
			defer mu.Unlock()
			return owned[pid] > 0
		}, func() {
			starting.Unlock()
		}
}
