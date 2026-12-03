//go:build linux

package ports

import (
	"os"
	osuser "os/user"
	"path/filepath"
	"strconv"
	"strings"
)

type procLister struct{}

func Default() Lister { return procLister{} }

func (procLister) List() ([]Port, error) {
	var entries []ProcNetEntry
	for _, f := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		b, err := os.ReadFile(f)
		if err != nil {
			continue // IPv6 may be disabled
		}
		entries = append(entries, ParseProcNet(string(b))...)
	}
	if len(entries) == 0 {
		return []Port{}, nil
	}
	names := socketOwners()
	users := map[int]string{}
	out := make([]Port, 0, len(entries))
	for _, e := range entries {
		u, ok := users[e.UID]
		if !ok {
			u = strconv.Itoa(e.UID)
			if found, err := osuser.LookupId(u); err == nil {
				u = found.Username
			}
			users[e.UID] = u
		}
		owner := names[e.Inode]
		out = append(out, Port{Port: e.Port, Proto: "tcp", User: u, ProcessName: owner.name, PID: owner.pid})
	}
	sortPorts(out)
	return dedupe(out), nil
}

type socketOwner struct {
	name string
	pid  int
}

// socketOwners maps socket inodes to a process holding them. A process's fd
// directory is unreadable to other users, but the agent is root.
func socketOwners() map[string]socketOwner {
	owners := map[string]socketOwner{}
	fds, _ := filepath.Glob("/proc/[0-9]*/fd/*")
	for _, fd := range fds {
		link, err := os.Readlink(fd)
		if err != nil || !strings.HasPrefix(link, "socket:[") {
			continue
		}
		inode := strings.TrimSuffix(strings.TrimPrefix(link, "socket:["), "]")
		if _, ok := owners[inode]; ok {
			continue
		}
		pidDir := filepath.Dir(filepath.Dir(fd))
		if comm, err := os.ReadFile(filepath.Join(pidDir, "comm")); err == nil {
			pid, _ := strconv.Atoi(filepath.Base(pidDir))
			owners[inode] = socketOwner{name: strings.TrimSpace(string(comm)), pid: pid}
		}
	}
	return owners
}

// ParentPID reads a process's parent from /proc/<pid>/stat, or 0.
func ParentPID(pid int) int {
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0
	}
	return ParseStatParent(string(b))
}
