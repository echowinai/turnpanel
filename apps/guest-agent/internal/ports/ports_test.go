package ports

import (
	"net"
	"reflect"
	"testing"
)

const procTCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  2001        0 11111 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22222 1 0000000000000000 100 0 0 10 0
   2: 0100007F:D431 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000  2001        0 33333 1 0000000000000000 100 0 0 10 0
`

func TestParseProcNetKeepsOnlyListeners(t *testing.T) {
	got := ParseProcNet(procTCP)
	want := []ProcNetEntry{{Port: 3000, UID: 2001, Inode: "11111"}, {Port: 8080, UID: 0, Inode: "22222"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

const lsofOut = `COMMAND   PID  USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node    41234 alice   23u  IPv6 0x3b1c8a2d4f5e6a7b      0t0  TCP *:3000 (LISTEN)
node    41234 alice   24u  IPv4 0x3b1c8a2d4f5e6a7c      0t0  TCP *:3000 (LISTEN)
Python\x20Launcher    555 alice    5u  IPv4 0x1      0t0  TCP 127.0.0.1:8080 (LISTEN)
ControlCe 700 alice   8u  IPv6 0x2      0t0  TCP [::1]:7000 (LISTEN)
`

func TestParseLsof(t *testing.T) {
	got := ParseLsof(lsofOut)
	want := []Port{
		{Port: 3000, Proto: "tcp", User: "alice", ProcessName: "node", PID: 41234},
		{Port: 7000, Proto: "tcp", User: "alice", ProcessName: "ControlCe", PID: 700},
		{Port: 8080, Proto: "tcp", User: "alice", ProcessName: "Python Launcher", PID: 555},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

type fakeLister struct{ next [][]Port }

func (f *fakeLister) List() ([]Port, error) {
	r := f.next[0]
	if len(f.next) > 1 {
		f.next = f.next[1:]
	}
	return r, nil
}

func TestWatcherReportsOnlyChanges(t *testing.T) {
	a := []Port{{Port: 3000, Proto: "tcp"}}
	l := &fakeLister{next: [][]Port{a, a, {}, {}}}
	var seen [][]Port
	w := &Watcher{Lister: l, OnChange: func(p []Port) { seen = append(seen, p) }}
	for i := 0; i < 4; i++ {
		w.Poll()
	}
	if len(seen) != 2 || len(seen[0]) != 1 || len(seen[1]) != 0 {
		t.Fatalf("changes: %+v", seen)
	}
}

func TestDefaultListerSeesARealListener(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skip("cannot listen:", err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	got, err := Default().List()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range got {
		if p.Port == port {
			return
		}
	}
	t.Skipf("listener on %d not visible (lsof missing or restricted): %+v", port, got)
}

func TestParseStatParent(t *testing.T) {
	if got := ParseStatParent("4242 (python3 -m (x)) S 4100 4242 4100 0 -1"); got != 4100 {
		t.Fatalf("got %d", got)
	}
	if got := ParseStatParent("garbage"); got != 0 {
		t.Fatalf("got %d", got)
	}
}

func TestAttributeWalksUpToTheJobsProcess(t *testing.T) {
	// harness 100 (job_a) -> bash 200 -> python 300 listening on 3000; 400 belongs to nobody.
	parents := map[int]int{300: 200, 200: 100, 100: 1, 400: 1}
	parent := func(pid int) int { return parents[pid] }
	ps := []Port{{Port: 3000, PID: 300}, {Port: 5432, PID: 400}, {Port: 9000}}
	got := Attribute(ps, map[int]string{100: "job_a"}, parent)
	if got[0].JobID != "job_a" || got[1].JobID != "" || got[2].JobID != "" {
		t.Fatalf("got %+v", got)
	}
	if ps[0].JobID != "" {
		t.Fatal("Attribute changed its input")
	}
}

func TestAttributeStopsOnALoop(t *testing.T) {
	parent := func(pid int) int { return map[int]int{5: 6, 6: 5}[pid] }
	got := Attribute([]Port{{Port: 1, PID: 5}}, map[int]string{99: "job"}, parent)
	if got[0].JobID != "" {
		t.Fatalf("got %+v", got)
	}
}
