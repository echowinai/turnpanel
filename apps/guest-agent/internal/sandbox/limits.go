package sandbox

import (
	"fmt"
	"strconv"
)

// Limits are the cgroup files a container's limits are written to (space-runtime.md section 9.2, item 6). Zero vCPUs
// or memory leaves that uncapped: the container may use all of the machine's, sharing it at the default weight.
func Limits(vcpus, memoryMiB int) map[string]string {
	out := map[string]string{
		"cpu.max":         "max",
		"cpu.weight":      "100",
		"memory.max":      "max",
		"memory.swap.max": "0",
		"pids.max":        "4096",
	}
	if vcpus > 0 {
		weight := vcpus * 100
		if weight > 10000 {
			weight = 10000
		}
		out["cpu.max"] = fmt.Sprintf("%d 100000", vcpus*100000)
		out["cpu.weight"] = strconv.Itoa(weight)
	}
	if memoryMiB > 0 {
		out["memory.max"] = strconv.FormatInt(int64(memoryMiB)<<20, 10)
	}
	return out
}

// capped is a limit from a container's configuration: none (zero) when the container is uncapped.
func capped(cfg Config, value int) int {
	if cfg.Uncapped {
		return 0
	}
	return value
}
