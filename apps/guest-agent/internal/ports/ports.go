// Package ports reports which TCP ports programs in the space are listening
// on (vm-networking.md section 5) and tells the host when that changes.
package ports

import (
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Port struct {
	Port        int    `json:"port"`
	Proto       string `json:"proto"`
	User        string `json:"user"`
	ProcessName string `json:"processName"`
	// PID is a process holding the socket, when the agent can see it.
	PID int `json:"pid,omitempty"`
	// JobID is the job whose process tree opened the port (Attribute), so the host can say which job
	// started a server (vm-networking.md section 5).
	JobID string `json:"jobId,omitempty"`
}

type Lister interface {
	List() ([]Port, error)
}

func sortPorts(ps []Port) {
	sort.Slice(ps, func(i, j int) bool {
		if ps[i].Port != ps[j].Port {
			return ps[i].Port < ps[j].Port
		}
		return ps[i].ProcessName < ps[j].ProcessName
	})
}

// dedupe drops the IPv4/IPv6 twin of a listener, which the host sees as one port.
func dedupe(ps []Port) []Port {
	seen := map[int]bool{}
	out := ps[:0]
	for _, p := range ps {
		if seen[p.Port] {
			continue
		}
		seen[p.Port] = true
		out = append(out, p)
	}
	return out
}

// ProcNetEntry is one listening socket from /proc/net/tcp or tcp6.
type ProcNetEntry struct {
	Port  int
	UID   int
	Inode string
}

// ParseProcNet reads the text of /proc/net/tcp{,6} and returns the sockets in
// the LISTEN state (0A).
func ParseProcNet(text string) []ProcNetEntry {
	var out []ProcNetEntry
	for i, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		// The first line is a header; a data row has at least the inode column.
		if i == 0 || len(f) < 10 || f[3] != "0A" {
			continue
		}
		colon := strings.LastIndexByte(f[1], ':')
		if colon < 0 {
			continue
		}
		port, err := strconv.ParseUint(f[1][colon+1:], 16, 16)
		if err != nil {
			continue
		}
		uid, _ := strconv.Atoi(f[7])
		out = append(out, ProcNetEntry{Port: int(port), UID: uid, Inode: f[9]})
	}
	return out
}

// ParseStatParent returns the parent pid from the text of /proc/<pid>/stat,
// or 0. The command name in parentheses may hold spaces and parentheses, so
// the fields are read after its last ")".
func ParseStatParent(stat string) int {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return 0
	}
	f := strings.Fields(stat[end+1:])
	if len(f) < 2 {
		return 0
	}
	ppid, _ := strconv.Atoi(f[1])
	return ppid
}

// ParseLsof reads the output of `lsof -nP -iTCP -sTCP:LISTEN`.
func ParseLsof(text string) []Port {
	var out []Port
	for i, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if i == 0 && len(f) > 0 && f[0] == "COMMAND" {
			continue
		}
		// COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME (LISTEN)
		if len(f) < 10 || f[len(f)-1] != "(LISTEN)" {
			continue
		}
		addr := f[len(f)-2]
		colon := strings.LastIndexByte(addr, ':')
		if colon < 0 {
			continue
		}
		port, err := strconv.Atoi(addr[colon+1:])
		if err != nil {
			continue
		}
		// lsof escapes spaces in command names as \x20.
		name := strings.ReplaceAll(f[0], `\x20`, " ")
		pid, _ := strconv.Atoi(f[1])
		out = append(out, Port{Port: port, Proto: "tcp", User: f[2], ProcessName: name, PID: pid})
	}
	sortPorts(out)
	return dedupe(out)
}

// Attribute names the job behind each port: it walks up from the process
// holding the socket through its parents (parent returns 0 when there is
// none) until it reaches a process the agent started for a job (jobs maps
// those pids to their job). A server a harness started through its shell is
// a grandchild of the harness, so the walk, not the pid alone, finds it.
func Attribute(ps []Port, jobs map[int]string, parent func(pid int) int) []Port {
	if len(jobs) == 0 {
		return ps
	}
	out := make([]Port, len(ps))
	for i, p := range ps {
		out[i] = p
		pid := p.PID
		// A bounded walk: a loop in a stale parent chain must not hang the watcher.
		for hops := 0; pid > 1 && hops < 64; hops++ {
			if job, ok := jobs[pid]; ok {
				out[i].JobID = job
				break
			}
			pid = parent(pid)
		}
	}
	return out
}

// JobLister wraps a Lister and attributes its ports to jobs (Attribute).
type JobLister struct {
	Lister Lister
	// Jobs returns the pids the agent started with their job ids.
	Jobs   func() map[int]string
	Parent func(pid int) int
}

func (j JobLister) List() ([]Port, error) {
	ps, err := j.Lister.List()
	if err != nil {
		return ps, err
	}
	return Attribute(ps, j.Jobs(), j.Parent), nil
}

// Watcher polls a Lister and calls OnChange with the full list whenever it
// differs from the last one. Polling is enough: previews do not need
// sub-second latency, and /proc has no change notification for sockets.
type Watcher struct {
	Lister   Lister
	Interval time.Duration
	OnChange func([]Port)

	mu   sync.Mutex
	last []Port
	stop chan struct{}
}

func (w *Watcher) Start() {
	w.stop = make(chan struct{})
	go func() {
		t := time.NewTicker(w.Interval)
		defer t.Stop()
		for {
			select {
			case <-w.stop:
				return
			case <-t.C:
				w.Poll()
			}
		}
	}()
}

func (w *Watcher) Stop() {
	if w.stop != nil {
		close(w.stop)
	}
}

// Poll checks once and reports a change.
func (w *Watcher) Poll() {
	ps, err := w.Lister.List()
	if err != nil {
		return
	}
	w.mu.Lock()
	changed := !reflect.DeepEqual(ps, w.last)
	w.last = ps
	w.mu.Unlock()
	if changed && w.OnChange != nil {
		w.OnChange(ps)
	}
}
