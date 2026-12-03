// Package proc starts and supervises processes for members: pipes or a pty,
// bounded replayable output, input, signals and exit events.
package proc

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/fs"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

type Config struct {
	Users users.Backend
	Paths fs.PathMapper
	// Reaper is non-nil when the agent is PID 1 and must reap orphans itself.
	Reaper *Reaper
	// RingCapacity overrides the 8 MiB default (tests use small rings).
	RingCapacity int
	// ProcessStarted and ProcessEnded are told about each process's job so
	// secret files can follow the job's lifetime.
	ProcessStarted func(jobID string)
	ProcessEnded   func(jobID string)
}

type Manager struct {
	cfg Config

	mu     sync.Mutex
	procs  map[string]*Process
	byStrm map[uint32]*outStream
	next   uint32
}

func NewManager(cfg Config) *Manager {
	if cfg.RingCapacity == 0 {
		cfg.RingCapacity = RingCapacity
	}
	return &Manager{cfg: cfg, procs: map[string]*Process{}, byStrm: map[uint32]*outStream{}}
}

type StartParams struct {
	User string `json:"user"`
	// Root runs the program as root with no member identity (env.apply).
	Root  bool              `json:"-"`
	Argv  []string          `json:"argv"`
	Cwd   string            `json:"cwd"`
	Env   map[string]string `json:"env"`
	Pty   *PtySize          `json:"pty"`
	JobID string            `json:"jobId"`
	Label string            `json:"label"`
	// KillGroupOnExit ends whatever is left of the process group once the
	// leader exits, so a service leaves nothing behind (ticket #205).
	KillGroupOnExit bool `json:"killGroupOnExit"`
}

// Start launches a process. Its output accumulates in the ring until the
// caller attaches a sink (Attach with afterSeq 0), so the response to
// proc.start can reach the host before any data.
func (m *Manager) Start(sp StartParams) (*Process, error) {
	if len(sp.Argv) == 0 || sp.Argv[0] == "" {
		return nil, protocol.Errf(protocol.CodeInvalidInput, "argv must name the program to run.")
	}
	var id users.Identity
	var err error
	if sp.Root {
		id = users.Identity{Name: "root", Home: "/root", VMHome: "/root"}
	} else if id, err = m.cfg.Users.Lookup(sp.User); err != nil {
		return nil, err
	}
	cwd := id.Home
	if sp.Cwd != "" {
		if cwd, err = m.cfg.Paths.Resolve(sp.Cwd); err != nil {
			return nil, err
		}
	}
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		return nil, protocol.Errf(protocol.CodeInvalidInput, "the working folder %q does not exist.", sp.Cwd)
	}
	argv := append([]string(nil), sp.Argv...)
	// Programs the space ships are named by their VM path; in host mode that
	// path maps into the space folder. Anything that does not map (/bin/sh) is
	// left alone.
	if !strings.ContainsAny(argv[0], `/\`) {
		// exec resolves bare names with the agent's PATH, not the child's, so
		// the space's own programs are looked up here first.
		if bin, err := m.cfg.Paths.Resolve("/space/bin/" + argv[0]); err == nil {
			if st, err := os.Stat(bin); err == nil && !st.IsDir() {
				argv[0] = bin
			}
		}
	} else if filepath.IsAbs(argv[0]) {
		if real, err := m.cfg.Paths.Resolve(argv[0]); err == nil {
			if _, err := os.Stat(real); err == nil {
				argv[0] = real
			}
		}
	}

	m.sweep()
	sp2, err := spawn(spawnRequest{
		argv: argv, dir: cwd, env: m.buildEnv(id, sp), id: id, pty: sp.Pty, reaper: m.cfg.Reaper,
	})
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	m.next++
	n := m.next
	p := &Process{
		id: "p" + strconv.FormatUint(uint64(n), 10), user: sp.User, jobID: sp.JobID, label: sp.Label,
		pty: sp.Pty != nil, started: time.Now(), sp: sp2, inq: make(chan []byte, 256),
		exitedCh: make(chan struct{}), killGroupOnExit: sp.KillGroupOnExit,
	}
	p.stdout = &outStream{id: n, ring: NewRing(m.cfg.RingCapacity), src: sp2.out, readerDone: make(chan struct{}), p: p}
	m.byStrm[p.stdout.id] = p.stdout
	if sp2.err != nil {
		m.next++
		p.stderr = &outStream{id: m.next, ring: NewRing(m.cfg.RingCapacity), src: sp2.err, readerDone: make(chan struct{}), p: p}
		m.byStrm[p.stderr.id] = p.stderr
	}
	m.procs[p.id] = p
	m.mu.Unlock()

	if m.cfg.ProcessStarted != nil {
		m.cfg.ProcessStarted(sp.JobID)
	}
	for _, s := range p.streams() {
		go p.pump(s)
	}
	go p.writeInput()
	go m.supervise(p)
	return p, nil
}

func (m *Manager) supervise(p *Process) {
	code, signal := p.sp.wait()
	if p.killGroupOnExit && p.sp.killGroup != nil {
		// Children the leader left (a daemon it forked, a shell's background
		// job) go with it, and stop holding the output pipes open; then the
		// rest of its tree that left the group (processTree).
		p.sp.killGroup()
		if p.sp.leftovers != nil && p.sp.leftovers() {
			_ = p.sp.signal("KILL")
		}
	}
	// Grandchildren can keep an output pipe open after the process is gone.
	// Give the pumps a moment to finish, then stop waiting for them so the exit
	// is reported; closing the readers makes the pumps return.
	timeout := time.After(300 * time.Millisecond)
	for _, s := range p.streams() {
		select {
		case <-s.readerDone:
		case <-timeout:
			_ = s.src.Close()
			<-s.readerDone
		}
	}
	for _, s := range p.streams() {
		_ = s.src.Close()
	}
	p.markExited(code, signal)
	if p.pty {
		go endLeftovers(p.sp, leftoverGrace)
	}
	if m.cfg.ProcessEnded != nil {
		m.cfg.ProcessEnded(p.jobID)
	}
}

// leftoverGrace is how long what a terminal left running gets after SIGHUP.
var leftoverGrace = time.Second

// endLeftovers ends what a terminal's process left running once it ended: a
// terminal's session ends with its shell, as closing a terminal window does,
// so nothing it started stays behind without a terminal to show or stop it.
// The kernel hangs up only the foreground job; background jobs, and children
// that ignore SIGHUP, get SIGKILL after the grace.
func endLeftovers(sp *spawned, grace time.Duration) {
	if sp.leftovers == nil || !sp.leftovers() {
		return
	}
	_ = sp.signal("HUP")
	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		if !sp.leftovers() {
			return
		}
	}
	_ = sp.signal("KILL")
}

// buildEnv gives the child a small, known environment plus what the host asked
// for. The agent's own environment is deliberately not inherited, so nothing
// the agent was started with (such as its token) can leak.
func (m *Manager) buildEnv(id users.Identity, sp StartParams) []string {
	env := map[string]string{
		"HOME": id.Home, "USER": id.Name, "LOGNAME": id.Name, "LANG": "C.UTF-8",
	}
	path := os.Getenv("PATH")
	if bin, err := m.cfg.Paths.Resolve("/space/bin"); err == nil {
		path = bin + string(os.PathListSeparator) + path
	}
	env["PATH"] = path
	for _, k := range []string{"TMPDIR", "SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT"} {
		if v, ok := os.LookupEnv(k); ok {
			env[k] = v
		}
	}
	if sp.Pty != nil {
		env["TERM"] = "xterm-256color"
	}
	for k, v := range sp.Env {
		if strings.HasPrefix(k, "TP_GUEST_") || strings.ContainsRune(k, '=') || k == "" {
			continue
		}
		env[k] = v
	}
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

func (m *Manager) get(procID string) (*Process, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p := m.procs[procID]
	if p == nil {
		return nil, protocol.Errf(protocol.CodeNotFound, "no process %q. It may have ended and been forgotten; call proc.list.", procID)
	}
	return p, nil
}

// Describe returns a process's info without attaching to it.
func (m *Manager) Describe(procID string) (Info, error) {
	p, err := m.get(procID)
	if err != nil {
		return Info{}, err
	}
	return p.info(), nil
}

// Attach makes sink the destination for the process and replays unacked output
// after the given seqs: stdout first, then stderr (omitted seqs mean 0).
func (m *Manager) Attach(procID string, sink Sink, after ...uint64) (Info, error) {
	p, err := m.get(procID)
	if err != nil {
		return Info{}, err
	}
	info := p.info()
	p.attach(sink, after...)
	return info, nil
}

// Detach stops sending to sink (the connection closed). Processes keep running
// and keep buffering.
func (m *Manager) Detach(sink Sink) {
	m.mu.Lock()
	ps := make([]*Process, 0, len(m.procs))
	for _, p := range m.procs {
		ps = append(ps, p)
	}
	m.mu.Unlock()
	for _, p := range ps {
		p.detach(sink)
	}
}

func (m *Manager) Ack(stream uint32, seq uint64) {
	m.mu.Lock()
	s := m.byStrm[stream]
	m.mu.Unlock()
	if s != nil {
		s.ack(seq)
	}
}

func (m *Manager) Input(procID string, data []byte, eof bool) error {
	p, err := m.get(procID)
	if err != nil {
		return err
	}
	p.mu.Lock()
	exited := p.exited
	p.mu.Unlock()
	if exited {
		return protocol.Errf(protocol.CodeNotFound, "process %q has already ended.", procID)
	}
	if eof {
		data = nil
		if p.pty {
			// Closing a pty's master would end the session; Ctrl-D is its EOF.
			data = []byte{4}
		}
	}
	// The queue is closed when the process exits; a send racing with that must
	// not panic the agent.
	defer func() { _ = recover() }()
	select {
	case p.inq <- data:
		return nil
	default:
		return protocol.Errf(protocol.CodeBusy, "the process is not reading its input. Wait and send it again.")
	}
}

func (m *Manager) Resize(procID string, cols, rows uint16) error {
	p, err := m.get(procID)
	if err != nil {
		return err
	}
	if !p.pty {
		return protocol.Errf(protocol.CodeInvalidInput, "process %q was not started with a terminal.", procID)
	}
	return p.sp.resize(cols, rows)
}

func (m *Manager) Signal(procID, signal string) error {
	p, err := m.get(procID)
	if err != nil {
		return err
	}
	p.mu.Lock()
	exited := p.exited
	p.mu.Unlock()
	// A process that ended can still have left something of its own running
	// (a child that ignored the signal its leader died of); the signal reaches
	// that, so a stop that escalates is never refused halfway.
	if exited && (p.sp.leftovers == nil || !p.sp.leftovers()) {
		return protocol.Errf(protocol.CodeNotFound, "process %q has already ended.", procID)
	}
	return p.sp.signal(signal)
}

func (m *Manager) List() []Info {
	m.sweep()
	m.mu.Lock()
	ps := make([]*Process, 0, len(m.procs))
	for _, p := range m.procs {
		ps = append(ps, p)
	}
	m.mu.Unlock()
	out := make([]Info, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.info())
	}
	return out
}

func (m *Manager) sweep() {
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, p := range m.procs {
		if p.done(now) {
			delete(m.procs, id)
			for _, s := range p.streams() {
				delete(m.byStrm, s.id)
			}
		}
	}
}

// Wait blocks until the process has exited or the timeout passes.
func (m *Manager) Wait(procID string, timeout time.Duration) bool {
	p, err := m.get(procID)
	if err != nil {
		return true
	}
	select {
	case <-p.exitedCh:
		return true
	case <-time.After(timeout):
		return false
	}
}

// Terminate stops every running process: SIGTERM, wait up to grace, then
// SIGKILL (system.shutdown, guest-agent.md section 3).
func (m *Manager) Terminate(grace time.Duration) {
	running := m.running()
	for _, p := range running {
		_ = p.sp.signal("TERM")
	}
	deadline := time.After(grace)
	for _, p := range running {
		select {
		case <-p.exitedCh:
		case <-deadline:
			goto kill
		}
	}
	return
kill:
	for _, p := range running {
		select {
		case <-p.exitedCh:
		default:
			_ = p.sp.signal("KILL")
		}
	}
	for _, p := range running {
		select {
		case <-p.exitedCh:
		case <-time.After(2 * time.Second):
		}
	}
}

func (m *Manager) running() []*Process {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []*Process
	for _, p := range m.procs {
		p.mu.Lock()
		if !p.exited {
			out = append(out, p)
		}
		p.mu.Unlock()
	}
	return out
}

func (i Info) String() string { return fmt.Sprintf("%s(pid %d)", i.ProcID, i.PID) }
