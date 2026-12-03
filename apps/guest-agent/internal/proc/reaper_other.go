//go:build !unix

package proc

// Reaper does not exist off Unix; the agent is never PID 1 there.
type Reaper struct{}

func StartReaper() *Reaper { return nil }
