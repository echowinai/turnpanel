package proc

import (
	"os/exec"
	"runtime"
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
)

// busyReaper reaps as fast as it can, as a PID 1 agent under load would.
func busyReaper(t *testing.T) *Reaper {
	r := &Reaper{waiters: map[int]chan syscall.WaitStatus{}, finished: map[int]finishedStatus{}}
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				r.reapAll()
			}
		}
	}()
	t.Cleanup(func() { close(stop); <-done })
	return r
}

// A command run with os/exec must not lose its status to the reaper, which
// made exec.Cmd.Wait fail with "waitid: no child processes".
func TestReaperLeavesExecCommandsAlone(t *testing.T) {
	busyReaper(t)
	var wg sync.WaitGroup
	errs := make(chan error, 400)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				if err := children.Run(exec.Command("true")); err != nil {
					errs <- err
				}
				if out, err := children.CombinedOutput(exec.Command("echo", "hi")); err != nil || string(out) != "hi\n" {
					errs <- err
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("command failed while the reaper ran: %v", err)
	}
}

// Children nobody waits for with os/exec are still collected, also when one
// an exec.Cmd owns has exited first and sits in front of them, and a status
// that arrives before Wait is asked for is kept.
func TestReaperCollectsUnownedChildren(t *testing.T) {
	// Children hang off the thread that forked them, in order, so starting both
	// from one thread puts the owned zombie first, where peeking finds it.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	owned := exec.Command("true")
	if err := children.Start(owned); err != nil {
		t.Fatal(err)
	}
	// Let it exit and stay a zombie until children.Wait below.
	time.Sleep(100 * time.Millisecond)
	if pid := peekZombie(); pid != owned.Process.Pid {
		t.Fatalf("peekZombie() = %d, want %d", pid, owned.Process.Pid)
	}
	if z := zombies(); !slices.Contains(z, owned.Process.Pid) {
		t.Fatalf("zombies() = %v, want it to hold %d", z, owned.Process.Pid)
	}
	r := busyReaper(t)

	orphan := exec.Command("sh", "-c", "exit 3")
	if err := orphan.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond) // finished before anyone waits
	got := make(chan syscall.WaitStatus, 1)
	go func() { got <- r.Wait(orphan.Process.Pid) }()
	select {
	case ws := <-got:
		if ws.ExitStatus() != 3 {
			t.Fatalf("exit status %d, want 3", ws.ExitStatus())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the reaper did not collect a child no exec.Cmd owns")
	}

	if err := children.Wait(owned); err != nil {
		t.Fatalf("the owned command's status was taken: %v", err)
	}
}
