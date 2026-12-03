package system

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// cgroupOOMKills reads how many of a cgroup's processes the kernel killed for want of memory (memory.events).
func cgroupOOMKills(dir string) (uint64, bool) {
	b, err := os.ReadFile(filepath.Join(dir, "memory.events"))
	if err != nil {
		return 0, false
	}
	return counter(string(b), "oom_kill")
}

// counter reads the value of a "name value" line, as /proc/vmstat and memory.events write them.
func counter(text, name string) (uint64, bool) {
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && f[0] == name {
			v, err := strconv.ParseUint(f[1], 10, 64)
			return v, err == nil
		}
	}
	return 0, false
}

// cgroupMemory reads a cgroup's memory in use and its limit. It reports false when there is no limit to read.
func cgroupMemory(dir string) (Used, bool) {
	max, err := readNumber(filepath.Join(dir, "memory.max"))
	if err != nil {
		return Used{}, false
	}
	cur, err := readNumber(filepath.Join(dir, "memory.current"))
	if err != nil {
		return Used{}, false
	}
	return Used{Used: min(cur, max), Total: max}, true
}

// cgroupCPU reads a cgroup's CPU limit in whole cores and its usage as times: busy is the microseconds its
// processes ran, total the microseconds its cores had since the epoch, so cpuPercent works on them as on /proc/stat.
func cgroupCPU(dir string, now time.Time) (int, cpuTimes, bool) {
	b, err := os.ReadFile(filepath.Join(dir, "cpu.max"))
	if err != nil {
		return 0, cpuTimes{}, false
	}
	f := strings.Fields(string(b))
	if len(f) != 2 || f[0] == "max" {
		return 0, cpuTimes{}, false
	}
	quota, err1 := strconv.ParseFloat(f[0], 64)
	period, err2 := strconv.ParseFloat(f[1], 64)
	if err1 != nil || err2 != nil || period <= 0 {
		return 0, cpuTimes{}, false
	}
	stat, err := os.ReadFile(filepath.Join(dir, "cpu.stat"))
	if err != nil {
		return 0, cpuTimes{}, false
	}
	var usage uint64
	for _, line := range strings.Split(string(stat), "\n") {
		if v, ok := strings.CutPrefix(line, "usage_usec "); ok {
			usage, _ = strconv.ParseUint(strings.TrimSpace(v), 10, 64)
		}
	}
	cores := quota / period
	total := uint64(float64(now.UnixMicro()) * cores)
	return int(math.Max(1, math.Round(cores))), cpuTimes{busy: usage, total: total}, true
}

func readNumber(path string) (uint64, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
}
