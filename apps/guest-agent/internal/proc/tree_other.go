//go:build !linux

package proc

// Off Linux there is no /proc to read: a signal reaches the leader's process
// group only.
func processTree(int) []int { return nil }
