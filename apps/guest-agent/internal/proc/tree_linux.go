package proc

import (
	"os"
	"strconv"
	"strings"
)

// procStat is what /proc/<pid>/stat says about a process's place in the tree.
type procStat struct{ pid, ppid, pgrp, sid int }

// parseStat reads the pid, parent, process group and session from the text of
// /proc/<pid>/stat. The command name in parentheses may hold spaces and
// parentheses, so the fields are read after its last ")".
func parseStat(s string) (procStat, bool) {
	open := strings.IndexByte(s, '(')
	end := strings.LastIndexByte(s, ')')
	if open < 1 || end < open {
		return procStat{}, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(s[:open]))
	if err != nil {
		return procStat{}, false
	}
	// state ppid pgrp session ...
	f := strings.Fields(s[end+1:])
	if len(f) < 4 {
		return procStat{}, false
	}
	ppid, err1 := strconv.Atoi(f[1])
	pgrp, err2 := strconv.Atoi(f[2])
	sid, err3 := strconv.Atoi(f[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return procStat{}, false
	}
	return procStat{pid: pid, ppid: ppid, pgrp: pgrp, sid: sid}, true
}

// readStats lists every process the agent can see.
func readStats() []procStat {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	out := make([]procStat, 0, len(ents))
	for _, e := range ents {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		b, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		if st, ok := parseStat(string(b)); ok {
			out = append(out, st)
		}
	}
	return out
}

// treeMembers returns the pids, apart from the leader, that belong to the tree
// a process started: every process still in its process group or session
// (Linux doesn't reuse an id while a group or session holds it, so these are
// the leader's even after it ended; an interactive shell's background jobs
// have groups of their own but stay in its session), and every descendant of
// the leader and of those, including ones that started a session of their own.
func treeMembers(leader int, stats []procStat) []int {
	self := os.Getpid()
	children := map[int][]int{}
	for _, st := range stats {
		children[st.ppid] = append(children[st.ppid], st.pid)
	}
	seen := map[int]bool{leader: true}
	var out, queue []int
	add := func(pid int) {
		if seen[pid] || pid <= 1 || pid == self {
			return
		}
		seen[pid] = true
		out = append(out, pid)
		queue = append(queue, pid)
	}
	for _, st := range stats {
		if st.pgrp == leader || st.sid == leader {
			add(st.pid)
		}
	}
	queue = append(queue, leader)
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, c := range children[pid] {
			add(c)
		}
	}
	return out
}

// processTree returns the live members of the tree a process started (treeMembers).
func processTree(leader int) []int { return treeMembers(leader, readStats()) }
