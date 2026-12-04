//go:build linux

package sandbox

import (
	"errors"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	containerCacheTarget  = 256 << 20
	containerReclaimBatch = 1 << 30
)

// reclaimContainerCache trims cold filesystem cache without imposing a total memory limit.
// The container's cgroup already disables swap, so reclaim cannot swap out application memory.
func reclaimContainerCache(cgroup string, stop <-chan struct{}, logger *log.Logger) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	reported := false
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			pressure, err := os.ReadFile("/proc/pressure/memory")
			if err != nil || !hostMemoryPressure(string(pressure)) {
				continue
			}
			err = reclaimColdCache(cgroup)
			switch {
			case err == nil, errors.Is(err, syscall.EAGAIN):
				// The kernel returns EAGAIN when it reclaims less than requested.
				reported = false
			case errors.Is(err, os.ErrNotExist):
				// A server restart temporarily disables the memory controller.
				// Retry on the next tick so reclamation resumes when it returns.
			default:
				if !reported {
					logger.Printf("could not reclaim uncapped container cache: %v", err)
					reported = true
				}
			}
		}
	}
}

// The kernel reports how much time at least one task stalled on memory.
func hostMemoryPressure(stats string) bool {
	for _, line := range strings.Split(stats, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "some" {
			continue
		}
		value, ok := strings.CutPrefix(fields[1], "avg10=")
		if !ok {
			return false
		}
		percent, err := strconv.ParseFloat(value, 64)
		return err == nil && percent >= 1
	}
	return false
}

func reclaimColdCache(cgroup string) error {
	stats, err := os.ReadFile(filepath.Join(cgroup, "memory.stat"))
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(stats), "\n") {
		value, ok := strings.CutPrefix(line, "inactive_file ")
		if !ok {
			continue
		}
		bytes, err := strconv.ParseUint(value, 10, 64)
		if err != nil {
			return err
		}
		if bytes <= containerCacheTarget {
			return nil
		}
		reclaim := min(bytes-containerCacheTarget, containerReclaimBatch)
		file, err := os.OpenFile(filepath.Join(cgroup, "memory.reclaim"), os.O_WRONLY, 0)
		if err != nil {
			return err
		}
		defer file.Close()
		_, err = file.WriteString(strconv.FormatUint(reclaim, 10))
		return err
	}
	return nil
}
