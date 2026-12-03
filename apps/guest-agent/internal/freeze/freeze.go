// Package freeze holds a VM's file system still for a backup (guest-agent.md section 3, `fs.freeze`): it flushes
// what is written, freezes the file system mounted at a path so the host can read its disk image as one moment,
// and thaws it again when asked or, whatever happens to the caller, when its watchdog runs out.
package freeze

import (
	"fmt"
	"path/filepath"
	"sync"
	"time"
)

// MaxSeconds is the longest a freeze may be asked to last: writes in the VM wait while it holds.
const MaxSeconds = 60

// Ops are the system calls, so the watchdog is tested without freezing anything.
type Ops interface {
	Sync()
	Freeze(path string) error
	Thaw(path string) error
}

// Freezer remembers what is frozen and thaws each one by its deadline.
type Freezer struct {
	ops    Ops
	mu     sync.Mutex
	frozen map[string]*time.Timer
	// after is time.AfterFunc; tests replace it.
	after func(time.Duration, func()) *time.Timer
}

func New(ops Ops) *Freezer {
	return &Freezer{ops: ops, frozen: map[string]*time.Timer{}, after: time.AfterFunc}
}

// Sync flushes every file system.
func (f *Freezer) Sync() { f.ops.Sync() }

// Freeze syncs, then freezes the file system at path for at most seconds (1 to MaxSeconds). Freezing what is
// already frozen moves its deadline.
func (f *Freezer) Freeze(path string, seconds int) (time.Time, error) {
	if !filepath.IsAbs(path) {
		return time.Time{}, fmt.Errorf("the path to freeze must be absolute, not %q", path)
	}
	if seconds < 1 || seconds > MaxSeconds {
		return time.Time{}, fmt.Errorf("a freeze lasts 1 to %d seconds, not %d", MaxSeconds, seconds)
	}
	path = filepath.Clean(path)
	f.mu.Lock()
	defer f.mu.Unlock()
	until := time.Now().Add(time.Duration(seconds) * time.Second)
	if t, ok := f.frozen[path]; ok {
		t.Reset(time.Duration(seconds) * time.Second)
		return until, nil
	}
	f.ops.Sync()
	if err := f.ops.Freeze(path); err != nil {
		return time.Time{}, err
	}
	f.frozen[path] = f.after(time.Duration(seconds)*time.Second, func() { _ = f.Thaw(path) })
	return until, nil
}

// Thaw lets writes go on again. Thawing what isn't frozen is not an error.
func (f *Freezer) Thaw(path string) error {
	path = filepath.Clean(path)
	f.mu.Lock()
	defer f.mu.Unlock()
	t, ok := f.frozen[path]
	if !ok {
		return nil
	}
	t.Stop()
	delete(f.frozen, path)
	return f.ops.Thaw(path)
}

// ThawAll is for shutting down: nothing stays frozen behind the agent.
func (f *Freezer) ThawAll() {
	f.mu.Lock()
	paths := make([]string, 0, len(f.frozen))
	for p := range f.frozen {
		paths = append(paths, p)
	}
	f.mu.Unlock()
	for _, p := range paths {
		_ = f.Thaw(p)
	}
}

// Frozen lists what is frozen now.
func (f *Freezer) Frozen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.frozen))
	for p := range f.frozen {
		out = append(out, p)
	}
	return out
}
