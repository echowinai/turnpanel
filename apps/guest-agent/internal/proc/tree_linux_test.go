package proc

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestParseStatReadsGroupAndSessionPastOddNames(t *testing.T) {
	st, ok := parseStat("4321 (my (odd) prog) S 12 4300 4200 0 -1 4194560")
	if !ok || st != (procStat{pid: 4321, ppid: 12, pgrp: 4300, sid: 4200}) {
		t.Fatalf("got %+v %v", st, ok)
	}
	if _, ok := parseStat("garbage"); ok {
		t.Fatal("garbage must not parse")
	}
}

func TestTreeMembersFindsGroupSessionAndDescendants(t *testing.T) {
	stats := []procStat{
		{pid: 100, ppid: 1, pgrp: 100, sid: 100}, // the leader
		{pid: 101, ppid: 100, pgrp: 100, sid: 100},
		{pid: 102, ppid: 100, pgrp: 102, sid: 100}, // a background job
		{pid: 103, ppid: 102, pgrp: 103, sid: 103}, // started a session of its own
		{pid: 104, ppid: 103, pgrp: 103, sid: 103},
		{pid: 105, ppid: 1, pgrp: 100, sid: 100}, // orphaned, still in the group
		{pid: 200, ppid: 1, pgrp: 200, sid: 200}, // unrelated
	}
	got := map[int]bool{}
	for _, pid := range treeMembers(100, stats) {
		got[pid] = true
	}
	for _, want := range []int{101, 102, 103, 104, 105} {
		if !got[want] {
			t.Errorf("missing %d in %v", want, got)
		}
	}
	if got[100] || got[200] || len(got) != 5 {
		t.Errorf("unexpected members %v", got)
	}
}

// alive is true while pid runs; a zombie waiting to be collected has ended.
func alive(pid int) bool {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	st := string(b)
	f := strings.Fields(st[strings.LastIndexByte(st, ')')+1:])
	return len(f) > 0 && f[0] != "Z" && f[0] != "X"
}

var pidLine = regexp.MustCompile(`pid=(\d+)`)

func pidsIn(t *testing.T, out string, n int) []int {
	t.Helper()
	var pids []int
	for _, m := range pidLine.FindAllStringSubmatch(out, -1) {
		pid, _ := strconv.Atoi(m[1])
		pids = append(pids, pid)
	}
	if len(pids) < n {
		t.Fatalf("want %d pids in %q", n, out)
	}
	return pids
}

func TestSignalEndsBackgroundJobsAndSessionsTheProcessStarted(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	// With job control a background job gets a group of its own; setsid leaves the session too.
	startSh(t, m, `set -m; sleep 60 & echo pid=$!; setsid sleep 60 & echo pid=$!; wait`, sink)
	var pids []int
	eventually(t, "pids", func() bool { return len(pidLine.FindAllString(sink.output(), -1)) == 2 })
	pids = pidsIn(t, sink.output(), 2)
	eventually(t, "children running", func() bool { return alive(pids[0]) && alive(pids[1]) })
	p := m.running()[0]
	if err := m.Signal(p.id, "SIGKILL"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	for _, pid := range pids {
		eventually(t, "child "+strconv.Itoa(pid)+" ended", func() bool { return !alive(pid) })
	}
}

func TestSignalAfterTheLeaderEndedReachesWhatItLeft(t *testing.T) {
	m := newManager(t, nil)
	sink := &fakeSink{}
	p := startSh(t, m, `(trap '' TERM HUP; exec sleep 60) >/dev/null 2>&1 & echo pid=$!`, sink)
	eventually(t, "pid", func() bool { return pidLine.MatchString(sink.output()) })
	pid := pidsIn(t, sink.output(), 1)[0]
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	if !alive(pid) {
		t.Fatal("the child should still run once its parent ended")
	}
	if err := m.Signal(p.id, "SIGKILL"); err != nil {
		t.Fatalf("a leftover must still be reachable: %v", err)
	}
	eventually(t, "leftover ended", func() bool { return !alive(pid) })
	if err := m.Signal(p.id, "SIGKILL"); err == nil {
		t.Fatal("with nothing left, the signal is refused as before")
	}
}

func TestATerminalsLeftoversEndWithIt(t *testing.T) {
	old := leftoverGrace
	leftoverGrace = 200 * time.Millisecond
	t.Cleanup(func() { leftoverGrace = old })
	m := newManager(t, nil)
	sink := &fakeSink{}
	p, err := m.Start(StartParams{
		User: "m-abc", Cwd: "/work", Pty: &PtySize{Cols: 80, Rows: 24},
		Argv: []string{"/bin/sh", "-c", `(trap '' HUP; exec sleep 60) >/dev/null 2>&1 & echo pid=$!`},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = m.Attach(p.id, sink)
	eventually(t, "pid", func() bool { return pidLine.MatchString(sink.output()) })
	pid := pidsIn(t, sink.output(), 1)[0]
	eventually(t, "exit", func() bool { return sink.exitCount() == 1 })
	eventually(t, "leftover ended", func() bool { return !alive(pid) })
}
