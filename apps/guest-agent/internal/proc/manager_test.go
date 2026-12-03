//go:build unix

package proc

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/fs"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

type dataMsg struct {
	stream uint32
	seq    uint64
	data   string
}

type fakeSink struct {
	mu     sync.Mutex
	data   []dataMsg
	events []string
	exits  []ExitEvent
	lost   []string
}

func (s *fakeSink) SendData(stream uint32, seq uint64, b []byte) error {
	s.mu.Lock()
	s.data = append(s.data, dataMsg{stream, seq, string(b)})
	s.mu.Unlock()
	return nil
}

func (s *fakeSink) SendEvent(name string, v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, name)
	switch e := v.(type) {
	case ExitEvent:
		s.exits = append(s.exits, e)
	default:
		if name == "proc.lost" {
			s.lost = append(s.lost, name)
		}
	}
	return nil
}

func (s *fakeSink) output() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	for _, d := range s.data {
		b.WriteString(d.data)
	}
	return b.String()
}

func (s *fakeSink) streamOutput(id uint32) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	for _, d := range s.data {
		if d.stream == id {
			b.WriteString(d.data)
		}
	}
	return b.String()
}

func (s *fakeSink) exitCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.exits)
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func newManager(t *testing.T, mutate func(*Config)) *Manager {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{"space", "work"} {
		_ = os.MkdirAll(filepath.Join(root, d), 0o755)
	}
	u := &users.Host{HomeRoot: filepath.Join(root, "home")}
	if err := u.Ensure("m-abc", 1000, "Ada"); err != nil {
		t.Fatal(err)
	}
	cfg := Config{Users: u, Paths: &fs.HostMapper{Root: root}}
	if mutate != nil {
		mutate(&cfg)
	}
	return NewManager(cfg)
}

func startSh(t *testing.T, m *Manager, script string, sink Sink) *Process {
	t.Helper()
	p, err := m.Start(StartParams{User: "m-abc", Argv: []string{"/bin/sh", "-c", script}, Cwd: "/work"})
	if err != nil {
		t.Fatal(err)
	}
	if sink != nil {
		if _, err := m.Attach(p.id, sink); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func TestStartRunsAProgramAndReportsOutputAndExit(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p := startSh(t, m, "echo out; echo err 1>&2; exit 3", sink)
	eventually(t, "exit event", func() bool { return sink.exitCount() == 1 })
	info, _ := m.Describe(p.id)
	if info.StderrStream == nil || *info.StderrStream == info.Stream {
		t.Fatalf("a plain process needs a separate stderr stream: %+v", info)
	}
	// Harness adapters parse stdout as JSON lines, so stderr must stay out of it.
	if got := sink.streamOutput(info.Stream); got != "out\n" {
		t.Fatalf("stdout %q", got)
	}
	if got := sink.streamOutput(*info.StderrStream); got != "err\n" {
		t.Fatalf("stderr %q", got)
	}
	if e := sink.exits[0]; e.Code == nil || *e.Code != 3 || e.Signal != nil {
		t.Fatalf("exit %+v", e)
	}
	// The exit event follows every data frame.
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if len(sink.events) == 0 || sink.events[len(sink.events)-1] != "proc.exit" {
		t.Fatalf("events %v", sink.events)
	}
}

func TestEnvironmentIsExplicitAndNeverCarriesTheToken(t *testing.T) {
	t.Setenv("TP_GUEST_TOKEN", "must-not-leak")
	t.Setenv("SOME_AMBIENT", "x")
	m := newManager(t, nil)
	sink := &fakeSink{}
	p, err := m.Start(StartParams{
		User: "m-abc", Argv: []string{"/bin/sh", "-c", "env"}, Cwd: "/work",
		Env: map[string]string{"FOO": "bar", "TP_GUEST_TOKEN": "also-no"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = m.Attach(p.id, sink)
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	out := sink.output()
	if !strings.Contains(out, "FOO=bar") || !strings.Contains(out, "USER=m-abc") {
		t.Fatalf("missing explicit env:\n%s", out)
	}
	for _, bad := range []string{"must-not-leak", "also-no", "SOME_AMBIENT"} {
		if strings.Contains(out, bad) {
			t.Fatalf("%s leaked into the child:\n%s", bad, out)
		}
	}
}

func TestOutputBeforeAttachIsBufferedAndReplayed(t *testing.T) {
	m := newManager(t, nil)
	p := startSh(t, m, "echo early", nil)
	m.Wait(p.id, 5*time.Second)
	sink := &fakeSink{}
	if _, err := m.Attach(p.id, sink); err != nil {
		t.Fatal(err)
	}
	if sink.output() != "early\n" || sink.exitCount() != 1 {
		t.Fatalf("output %q exits %d", sink.output(), sink.exitCount())
	}
}

func TestReattachReplaysOnlyAfterTheAckedSeq(t *testing.T) {
	m := newManager(t, nil)
	first := &fakeSink{}
	p := startSh(t, m, "echo one; sleep 0.3; echo two; sleep 0.3; echo three; sleep 0.3", first)
	eventually(t, "first line", func() bool { return strings.Contains(first.output(), "one") })
	first.mu.Lock()
	ackedSeq := first.data[0].seq
	first.mu.Unlock()
	m.Ack(p.stdout.id, ackedSeq)
	m.Detach(first) // connection lost

	m.Wait(p.id, 5*time.Second)
	second := &fakeSink{}
	if _, err := m.Attach(p.id, second, ackedSeq); err != nil {
		t.Fatal(err)
	}
	if got := second.output(); got != "two\nthree\n" {
		t.Fatalf("replay %q", got)
	}
	// What the old sink received after detaching: nothing.
	if strings.Contains(first.output(), "three") {
		t.Fatal("a detached sink must not receive more output")
	}
}

func TestOverflowWhileDetachedIsReportedAsLost(t *testing.T) {
	m := newManager(t, func(c *Config) { c.RingCapacity = 64 })
	// 40 separate writes of 10 bytes each, with pauses so they are separate chunks.
	p := startSh(t, m, `i=0; while [ $i -lt 40 ]; do echo 123456789; sleep 0.01; i=$((i+1)); done`, nil)
	m.Wait(p.id, 10*time.Second)
	sink := &fakeSink{}
	if _, err := m.Attach(p.id, sink); err != nil {
		t.Fatal(err)
	}
	if len(sink.lost) != 1 {
		t.Fatalf("expected one proc.lost, events: %v", sink.events)
	}
	if n := len(sink.output()); n > 64+10 || n == 0 {
		t.Fatalf("replayed %d bytes from a 64-byte ring", n)
	}
}

func TestInputAndEOFReachTheProcess(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p, _ := m.Start(StartParams{User: "m-abc", Argv: []string{"/bin/cat"}, Cwd: "/work"})
	_, _ = m.Attach(p.id, sink)
	if err := m.Input(p.id, []byte("ping\n"), false); err != nil {
		t.Fatal(err)
	}
	eventually(t, "echo", func() bool { return sink.output() == "ping\n" })
	if err := m.Input(p.id, nil, true); err != nil {
		t.Fatal(err)
	}
	eventually(t, "exit after EOF", func() bool { return sink.exitCount() == 1 })
}

func TestSignalReachesTheWholeProcessGroup(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p := startSh(t, m, "sleep 60 & wait", sink)
	time.Sleep(100 * time.Millisecond)
	if err := m.Signal(p.id, "SIGTERM"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	e := sink.exits[0]
	if e.Signal == nil || *e.Signal != "SIGTERM" || e.Code != nil {
		t.Fatalf("exit %+v", e)
	}
	if err := m.Signal(p.id, "SIGWHAT"); err == nil {
		t.Fatal("unknown signals must be refused")
	}
}

func TestTerminateKillsProcessesThatIgnoreSIGTERM(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p := startSh(t, m, `trap '' TERM; echo ready; while true; do sleep 1; done`, sink)
	eventually(t, "ready", func() bool { return strings.Contains(sink.output(), "ready") })
	start := time.Now()
	m.Terminate(300 * time.Millisecond)
	if time.Since(start) < 250*time.Millisecond {
		t.Fatal("should have waited out the grace period")
	}
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	if s := sink.exits[0].Signal; s == nil || *s != "SIGKILL" {
		t.Fatalf("exit %+v", sink.exits[0])
	}
	_ = p
}

func TestPtyProcessGetsATerminalAndResizes(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p, err := m.Start(StartParams{
		User: "m-abc", Cwd: "/work", Pty: &PtySize{Cols: 100, Rows: 30},
		Argv: []string{"/bin/sh", "-c", `[ -t 0 ] && stty size; read x; stty size`},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = m.Attach(p.id, sink)
	eventually(t, "first size", func() bool { return strings.Contains(sink.output(), "30 100") })
	if err := m.Resize(p.id, 50, 20); err != nil {
		t.Fatal(err)
	}
	_ = m.Input(p.id, []byte("go\n"), false)
	eventually(t, "second size", func() bool { return strings.Contains(sink.output(), "20 50") })
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
}

func TestJobCallbacksFireForEachProcess(t *testing.T) {
	var mu sync.Mutex
	var started, ended []string
	m := newManager(t, func(c *Config) {
		c.ProcessStarted = func(j string) { mu.Lock(); started = append(started, j); mu.Unlock() }
		c.ProcessEnded = func(j string) { mu.Lock(); ended = append(ended, j); mu.Unlock() }
	})
	p, _ := m.Start(StartParams{User: "m-abc", Argv: []string{"/bin/sh", "-c", "true"}, JobID: "job-9"})
	m.Wait(p.id, 5*time.Second)
	eventually(t, "end callback", func() bool { mu.Lock(); defer mu.Unlock(); return len(ended) == 1 })
	if started[0] != "job-9" || ended[0] != "job-9" {
		t.Fatalf("%v %v", started, ended)
	}
}

func TestStartRefusesBadRequests(t *testing.T) {
	m := newManager(t, nil)
	cases := map[string]StartParams{
		"empty argv":      {User: "m-abc"},
		"unknown user":    {User: "m-zzz", Argv: []string{"/bin/true"}},
		"cwd outside":     {User: "m-abc", Argv: []string{"/bin/true"}, Cwd: "/etc"},
		"cwd missing":     {User: "m-abc", Argv: []string{"/bin/true"}, Cwd: "/work/nope"},
		"missing program": {User: "m-abc", Argv: []string{"definitely-not-a-program-xyz"}},
	}
	for name, p := range cases {
		if _, err := m.Start(p); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}

func TestListShowsRunningAndRecentlyExited(t *testing.T) {
	m := newManager(t, nil)
	p := startSh(t, m, "echo hi", nil)
	m.Wait(p.id, 5*time.Second)
	infos := m.List()
	if len(infos) != 1 || !infos[0].Exited || infos[0].LastSeq == 0 || infos[0].User != "m-abc" {
		t.Fatalf("%+v", infos)
	}
}

func TestSpaceBinIsOnPATH(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	real, _ := m.cfg.Paths.Resolve("/space/bin")
	_ = os.MkdirAll(real, 0o755)
	script := filepath.Join(real, "hello-tool")
	_ = os.WriteFile(script, []byte("#!/bin/sh\necho from-space-bin\n"), 0o755)
	p, err := m.Start(StartParams{User: "m-abc", Argv: []string{"hello-tool"}, Cwd: "/work"})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = m.Attach(p.id, sink)
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	if !bytes.Contains([]byte(sink.output()), []byte("from-space-bin")) {
		t.Fatalf("output %q", sink.output())
	}
}

func TestStderrIsBufferedAckedAndReplayedIndependently(t *testing.T) {
	m := newManager(t, nil)
	first := &fakeSink{}
	p := startSh(t, m, "echo o1; echo e1 1>&2; sleep 0.3; echo o2; echo e2 1>&2; sleep 0.3", first)
	info, _ := m.Describe(p.id)
	errStream := *info.StderrStream
	eventually(t, "first lines", func() bool {
		return first.streamOutput(info.Stream) == "o1\n" && first.streamOutput(errStream) == "e1\n"
	})
	m.Ack(info.Stream, 1) // stdout acked, stderr not
	m.Detach(first)
	m.Wait(p.id, 5*time.Second)
	second := &fakeSink{}
	if _, err := m.Attach(p.id, second, 1, 0); err != nil {
		t.Fatal(err)
	}
	if got := second.streamOutput(info.Stream); got != "o2\n" {
		t.Fatalf("stdout replay %q", got)
	}
	if got := second.streamOutput(errStream); got != "e1\ne2\n" {
		t.Fatalf("stderr replay %q", got)
	}
}

func TestPtyHasASingleStream(t *testing.T) {
	m := newManager(t, nil)
	p, err := m.Start(StartParams{User: "m-abc", Cwd: "/work", Pty: &PtySize{Cols: 80, Rows: 24}, Argv: []string{"/bin/sh", "-c", "echo x 1>&2"}})
	if err != nil {
		t.Fatal(err)
	}
	info, _ := m.Describe(p.id)
	if info.StderrStream != nil {
		t.Fatal("a pty process has one stream")
	}
}

func TestClosingStdinEndsAProgramThatReadsToEOF(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p, _ := m.Start(StartParams{User: "m-abc", Argv: []string{"/bin/sh", "-c", "n=0; while read l; do n=$((n+1)); done; echo lines=$n"}, Cwd: "/work"})
	_, _ = m.Attach(p.id, sink)
	_ = m.Input(p.id, []byte("a\nb\n"), false)
	_ = m.Input(p.id, nil, true)
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	if !strings.Contains(sink.output(), "lines=2") {
		t.Fatalf("output %q", sink.output())
	}
}

func TestKillGroupOnExitEndsWhatTheLeaderLeftBehind(t *testing.T) {
	for _, kill := range []bool{false, true} {
		m := newManager(t, nil)
		sink := &fakeSink{}
		pidFile := filepath.Join(t.TempDir(), "child.pid")
		// The leader forks a long sleep that keeps running after it exits.
		script := "sleep 60 >/dev/null 2>&1 & echo $! > " + pidFile + "; exit 3"
		p, err := m.Start(StartParams{
			User: "m-abc", Argv: []string{"/bin/sh", "-c", script}, Cwd: "/work", KillGroupOnExit: kill,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := m.Attach(p.id, sink); err != nil {
			t.Fatal(err)
		}
		eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
		raw, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		child, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil {
			t.Fatal(err)
		}
		alive := func() bool {
			if syscall.Kill(child, 0) != nil {
				return false
			}
			// A killed child the test's process doesn't reap shows as a zombie.
			stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", child))
			return err != nil || !strings.Contains(string(stat), ") Z ")
		}
		if kill {
			eventually(t, "the child to be killed", func() bool { return !alive() })
		} else {
			if !alive() {
				t.Fatal("without the flag the child keeps running")
			}
			_ = syscall.Kill(child, syscall.SIGKILL)
		}
	}
}
