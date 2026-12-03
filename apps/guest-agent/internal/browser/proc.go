package browser

import (
	"io"
	"os"
	"sync"
	"time"
)

// spec describes one program to start.
type spec struct {
	argv []string
	env  []string
	// extra become fds 3, 4, ... in the child.
	extra []*os.File
	// stdout makes the child's standard output readable on child.stdout.
	stdout bool
}

// child is a started program.
type child struct {
	pid    int
	stdout io.ReadCloser
	done   chan struct{}
	signal func(name string)

	once sync.Once
}

func (c *child) kill() {
	select {
	case <-c.done:
		return
	default:
	}
	c.signal("KILL")
}

// terminate asks the program to end and kills it if it has not within grace.
func (c *child) terminate(grace time.Duration) {
	select {
	case <-c.done:
		return
	default:
	}
	c.signal("TERM")
	select {
	case <-c.done:
	case <-time.After(grace):
		c.signal("KILL")
		<-c.done
	}
}

func (m *Manager) launch(s spec) (*child, error) { return start(m.cfg, s) }

// waitForDisplay waits until the X server's socket exists, or gives up.
func waitForDisplay(display string, gone <-chan struct{}, limit time.Duration) {
	if len(display) < 2 || display[0] != ':' {
		return
	}
	path := "/tmp/.X11-unix/X" + display[1:]
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		select {
		case <-gone:
			return
		case <-time.After(20 * time.Millisecond):
		}
	}
}
