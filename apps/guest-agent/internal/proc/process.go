package proc

import (
	"io"
	"sync"
	"time"
)

// Sink is where a process's output and events go: the current connection to
// the host. *protocol.Conn implements it.
type Sink interface {
	SendData(stream uint32, seq uint64, data []byte) error
	SendEvent(event string, data any) error
}

// PtySize is the terminal size of a pty process.
type PtySize struct {
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

// Info is what proc.list reports about a process.
type Info struct {
	ProcID string `json:"procId"`
	Stream uint32 `json:"stream"`
	// StderrStream is absent for a pty process, which has a single stream.
	StderrStream *uint32 `json:"stderrStream,omitempty"`
	User         string  `json:"user"`
	JobID        string  `json:"jobId,omitempty"`
	Label        string  `json:"label,omitempty"`
	PID          int     `json:"pid"`
	Pty          bool    `json:"pty"`
	StartedAt    string  `json:"startedAt"`
	LastSeq      uint64  `json:"lastSeq"`
	LastErrSeq   uint64  `json:"lastStderrSeq"`
	Exited       bool    `json:"exited"`
	Code         *int    `json:"code"`
	Signal       *string `json:"signal"`
}

// ExitEvent is the payload of evt proc.exit.
type ExitEvent struct {
	ProcID string  `json:"procId"`
	Code   *int    `json:"code"`
	Signal *string `json:"signal"`
}

// LostEvent is the payload of evt proc.lost.
type LostEvent struct {
	ProcID string `json:"procId"`
	Stream uint32 `json:"stream"`
	Lost
}

// outStream is one replayable byte stream of a process (stdout or stderr).
// Its ring is guarded by the process's mutex.
type outStream struct {
	id         uint32
	ring       *Ring
	src        io.ReadCloser
	readerDone chan struct{}
	p          *Process
}

type Process struct {
	id      string
	user    string
	jobID   string
	label   string
	pty     bool
	started time.Time
	sp      *spawned

	stdout *outStream
	stderr *outStream // nil with a pty

	inq chan []byte

	mu           sync.Mutex
	sink         Sink
	exited       bool
	code         *int
	signal       *string
	exitAt       time.Time
	exitReported bool

	exitedCh chan struct{}
	// killGroupOnExit: StartParams.KillGroupOnExit.
	killGroupOnExit bool
}

func (p *Process) streams() []*outStream {
	if p.stderr == nil {
		return []*outStream{p.stdout}
	}
	return []*outStream{p.stdout, p.stderr}
}

func (p *Process) info() Info {
	p.mu.Lock()
	defer p.mu.Unlock()
	i := Info{
		ProcID: p.id, Stream: p.stdout.id, User: p.user, JobID: p.jobID, Label: p.label,
		PID: p.sp.pid, Pty: p.pty, StartedAt: p.started.UTC().Format(time.RFC3339Nano),
		LastSeq: p.stdout.ring.LastSeq(), Exited: p.exited, Code: p.code, Signal: p.signal,
	}
	if p.stderr != nil {
		id := p.stderr.id
		i.StderrStream = &id
		i.LastErrSeq = p.stderr.ring.LastSeq()
	}
	return i
}

// pump copies one stream's output into its ring and, when a host is attached,
// on to it. The ring write comes first so nothing is lost if the send fails.
func (p *Process) pump(s *outStream) {
	defer close(s.readerDone)
	buf := make([]byte, 32<<10)
	for {
		n, err := s.src.Read(buf)
		if n > 0 {
			p.mu.Lock()
			seq := s.ring.Append(buf[:n])
			if p.sink != nil {
				_ = p.sink.SendData(s.id, seq, buf[:n])
			}
			p.mu.Unlock()
		}
		if err != nil {
			return
		}
	}
}

// writeInput feeds stdin from a queue so a child that is not reading cannot
// block the connection's read loop.
func (p *Process) writeInput() {
	defer p.sp.in.Close()
	for data := range p.inq {
		if data == nil { // end of input: the child sees EOF on stdin
			_ = p.sp.in.Close()
			continue
		}
		if _, err := p.sp.in.Write(data); err != nil {
			// The process is gone or closed its stdin; drain the rest.
			for range p.inq {
			}
			return
		}
	}
}

// markExited records the exit and tells the attached host. Output has been
// drained (or given up on) by now, so the event follows all data on the streams.
func (p *Process) markExited(code *int, signal *string) {
	p.mu.Lock()
	p.exited, p.code, p.signal, p.exitAt = true, code, signal, time.Now()
	if p.sink != nil {
		_ = p.sink.SendEvent("proc.exit", ExitEvent{ProcID: p.id, Code: code, Signal: signal})
		p.exitReported = true
	}
	p.mu.Unlock()
	close(p.exitedCh)
	close(p.inq)
}

// attach acks everything up to the given seqs, replays what is left and makes
// sink the live destination. afterSeq[i] is for streams()[i].
func (p *Process) attach(sink Sink, after ...uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i, s := range p.streams() {
		var a uint64
		if i < len(after) {
			a = after[i]
		}
		s.ring.Ack(a)
		chunks, lost := s.ring.After(a)
		if lost != nil {
			_ = sink.SendEvent("proc.lost", LostEvent{ProcID: p.id, Stream: s.id, Lost: *lost})
		}
		for _, c := range chunks {
			_ = sink.SendData(s.id, c.Seq, c.Data)
		}
	}
	p.sink = sink
	if p.exited {
		_ = sink.SendEvent("proc.exit", ExitEvent{ProcID: p.id, Code: p.code, Signal: p.signal})
		p.exitReported = true
	}
}

func (p *Process) detach(sink Sink) {
	p.mu.Lock()
	if p.sink == sink {
		p.sink = nil
	}
	p.mu.Unlock()
}

func (s *outStream) ack(seq uint64) {
	s.p.mu.Lock()
	s.ring.Ack(seq)
	s.p.mu.Unlock()
}

// done reports whether the manager may forget the process: it ended, the host
// has been told, and nothing is waiting to be acked. The grace period keeps the
// record around a little longer so a host that reconnects right after the exit
// event still finds it in proc.list.
func (p *Process) done(now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.exited {
		return false
	}
	age := now.Sub(p.exitAt)
	if age > time.Hour {
		return true
	}
	pending := 0
	for _, s := range p.streams() {
		pending += s.ring.Len()
	}
	return p.exitReported && pending == 0 && age > 30*time.Second
}

// ID is the process's id as the host sees it.
func (p *Process) ID() string { return p.id }
