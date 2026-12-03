//go:build unix

package proc

import (
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
)

// Reaper collects exit statuses for every child, including orphans that were
// re-parented to us when we are PID 1. It is the only waiter for processes the
// proc manager starts and hands each its status. Commands the agent runs with
// os/exec wait for themselves, so they go through package children and the
// reaper leaves their pids alone; a blanket wait4(-1) would steal their
// statuses and their Wait would fail with ECHILD.
type Reaper struct {
	mu      sync.Mutex
	waiters map[int]chan syscall.WaitStatus
	// finished holds statuses that arrived before anyone asked, with the time
	// they arrived so orphans' entries can be pruned.
	finished map[int]finishedStatus
}

type finishedStatus struct {
	ws syscall.WaitStatus
	at time.Time
}

func StartReaper() *Reaper {
	r := &Reaper{waiters: map[int]chan syscall.WaitStatus{}, finished: map[int]finishedStatus{}}
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGCHLD)
	go func() {
		// SIGCHLD can coalesce, so a slow tick backs it up.
		tick := time.NewTicker(time.Second)
		for {
			select {
			case <-ch:
			case <-tick.C:
			}
			r.reapAll()
		}
	}()
	return r
}

func (r *Reaper) reapAll() {
	isOwned, release := children.Hold()
	defer release()
	for {
		pid := peekZombie()
		if pid <= 0 {
			return
		}
		if isOwned(pid) {
			// Its exec.Cmd will collect it. Other zombies may sit behind it, where
			// peeking cannot see them, so look for them by name.
			for _, z := range zombies() {
				if !isOwned(z) {
					r.reap(z)
				}
			}
			return
		}
		if !r.reap(pid) {
			return
		}
	}
}

// reap collects one zombie and hands its status to whoever waits for it.
func (r *Reaper) reap(pid int) bool {
	var ws syscall.WaitStatus
	got, err := syscall.Wait4(pid, &ws, syscall.WNOHANG, nil)
	if got != pid || err != nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if ch, ok := r.waiters[pid]; ok {
		delete(r.waiters, pid)
		ch <- ws
		return true
	}
	now := time.Now()
	r.finished[pid] = finishedStatus{ws, now}
	for p, f := range r.finished {
		if now.Sub(f.at) > time.Minute {
			delete(r.finished, p)
		}
	}
	return true
}

// Wait returns the exit status of a child we started.
func (r *Reaper) Wait(pid int) syscall.WaitStatus {
	r.mu.Lock()
	if f, ok := r.finished[pid]; ok {
		delete(r.finished, pid)
		r.mu.Unlock()
		return f.ws
	}
	ch := make(chan syscall.WaitStatus, 1)
	r.waiters[pid] = ch
	r.mu.Unlock()
	return <-ch
}
