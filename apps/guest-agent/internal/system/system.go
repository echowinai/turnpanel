// Package system holds the agent's view of the machine: resources, the clock,
// mounts and the package-manager command for env.apply.
package system

import (
	"regexp"
	"runtime"
	"sync"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

const AgentVersion = "0.1.0"

// Status is the payload of system.status and evt system.metrics. Memory and
// disk are in bytes, uptime in seconds.
type Status struct {
	Specs    Specs      `json:"specs"`
	WorkDisk *Used      `json:"workDisk,omitempty"`
	CPU      CPU        `json:"cpu"`
	Memory   Used       `json:"memory"`
	Disk     Used       `json:"disk"`
	Uptime   float64    `json:"uptime"`
	Load     [3]float64 `json:"load"`
	// OOMKills is how many processes the kernel killed for want of memory since the machine started: the VM's
	// whole kernel (/proc/vmstat), or a container's own cgroup (memory.events). Absent where it can't be read.
	OOMKills *uint64 `json:"oomKills,omitempty"`
}

type CPU struct {
	Cores   int     `json:"cores"`
	Percent float64 `json:"percent"`
}

type Used struct {
	Used  uint64 `json:"used"`
	Total uint64 `json:"total"`
}

// Sampler produces Status values. CPU percent is measured between two calls,
// so the first call reports the average since boot.
type Sampler struct {
	// DiskPath is where disk usage is measured (the data disk in a VM).
	DiskPath string
	// Cgroup, when set, is the container's own cgroup (docs/specs/space-runtime.md section 9): memory and CPU come
	// from its usage and limits, since /proc shows the whole host's.
	Cgroup string

	specOnce sync.Once
	specs    Specs
	mu       sync.Mutex
	prev     cpuTimes
	have     bool
}

func (s *Sampler) Status() Status {
	st := Status{CPU: CPU{Cores: runtime.NumCPU()}}
	s.specOnce.Do(func() { s.specs = collectSpecs() })
	st.Specs = s.specs
	st.Memory = readMemory()
	st.Disk = readDisk(s.DiskPath)
	st.WorkDisk = separateWorkDisk(s.DiskPath)
	st.Uptime = readUptime()
	st.Load = readLoad()
	if n, ok := readOOMKills(); ok {
		st.OOMKills = &n
	}
	cur, ok := readCPUTimes()
	if s.Cgroup != "" {
		if mem, ok := cgroupMemory(s.Cgroup); ok {
			st.Memory = mem
		}
		// /proc/vmstat counts the whole host's kills; the container's are its cgroup's.
		st.OOMKills = nil
		if n, ok := cgroupOOMKills(s.Cgroup); ok {
			st.OOMKills = &n
		}
		if cores, times, found := cgroupCPU(s.Cgroup, time.Now()); found {
			st.CPU.Cores, cur, ok = cores, times, true
		}
	}
	if ok {
		s.mu.Lock()
		if s.have {
			st.CPU.Percent = cpuPercent(s.prev, cur)
		} else {
			st.CPU.Percent = cpuPercent(cpuTimes{}, cur)
		}
		s.prev, s.have = cur, true
		s.mu.Unlock()
	}
	return st
}

type cpuTimes struct{ busy, total uint64 }

func cpuPercent(prev, cur cpuTimes) float64 {
	dt := cur.total - prev.total
	if dt == 0 || cur.total < prev.total {
		return 0
	}
	p := float64(cur.busy-prev.busy) / float64(dt) * 100
	if p < 0 {
		return 0
	}
	if p > 100 {
		return 100
	}
	return p
}

var started = time.Now()

// Mounter mounts what the guest needs before it talks to the host: the data
// disk, /space, /work and the granted folder shares (base-image.md section 3,
// space-runtime.md section 5).
type Mounter interface {
	MountAll() error
}

// NoopMounter is used in host mode, where the folders already exist, and in VM
// mode until the base image work defines the disk layout.
type NoopMounter struct{}

func (NoopMounter) MountAll() error { return nil }

// Package names are passed to apk as arguments; requiring a leading letter or
// digit keeps a name from being read as an option.
var packageName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]*([=~][A-Za-z0-9._+~-]+)?$`)

// ApkAddCommand is the command env.apply runs.
func ApkAddCommand(packages []string) ([]string, error) {
	if len(packages) == 0 {
		return nil, protocol.Errf(protocol.CodeInvalidInput, "packages is empty. List the Alpine packages to install.")
	}
	argv := []string{"apk", "add", "--no-cache"}
	for _, p := range packages {
		if !packageName.MatchString(p) {
			return nil, protocol.Errf(protocol.CodeInvalidInput, "%q is not a valid package name.", p)
		}
		argv = append(argv, p)
	}
	return argv, nil
}
