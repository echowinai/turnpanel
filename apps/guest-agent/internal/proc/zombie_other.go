//go:build unix && !linux

package proc

// The agent is PID 1 only on Linux; elsewhere the reaper finds nothing to do.
func peekZombie() int { return 0 }
func zombies() []int  { return nil }
