package proc

import (
	"io"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

type spawnRequest struct {
	argv   []string
	dir    string
	env    []string
	id     users.Identity
	pty    *PtySize
	reaper *Reaper
}

// spawned is a started process, whatever the platform did to start it.
type spawned struct {
	pid int
	// out carries stdout, or the pty master (where stdout and stderr are one).
	out io.ReadCloser
	// err is stderr on its own pipe; nil with a pty, which has one stream.
	// Harness adapters parse stdout as JSON lines, so stderr must not be mixed in.
	err io.ReadCloser
	in  io.WriteCloser
	// wait blocks until exit. code is nil when a signal ended the process.
	wait   func() (code *int, signal *string)
	signal func(name string) error
	// leftovers says whether anything of the process's tree still runs after
	// the process itself ended; nil where that can't be known.
	leftovers func() bool
	// killGroup sends SIGKILL to the process group alone, never to a lone pid
	// that may have been reused. Nil where there are no process groups.
	killGroup func()
	resize    func(cols, rows uint16) error
}
