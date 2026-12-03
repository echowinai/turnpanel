//go:build !linux

package system

import "time"

// Off Linux (host mode on a developer machine) only what Go can see portably
// is reported; the Resources page is about VMs, so zeros are honest here.

func readMemory() Used               { return Used{} }
func readLoad() (l [3]float64)       { return }
func readCPUTimes() (cpuTimes, bool) { return cpuTimes{}, false }
func readUptime() float64            { return time.Since(started).Seconds() }
func readOOMKills() (uint64, bool)   { return 0, false }
