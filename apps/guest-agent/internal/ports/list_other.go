//go:build !linux

package ports

import (
	"context"
	"os/exec"
	"time"
)

type lsofLister struct{}

// Default lists listeners with lsof, which macOS ships. Where lsof is missing
// (Windows) the list is empty rather than an error: previews just find nothing.
func Default() Lister { return lsofLister{} }

func (lsofLister) List() ([]Port, error) {
	path, err := exec.LookPath("lsof")
	if err != nil {
		return []Port{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// lsof exits 1 when it finds nothing; the output is what matters.
	out, _ := exec.CommandContext(ctx, path, "-nP", "-iTCP", "-sTCP:LISTEN").Output()
	ps := ParseLsof(string(out))
	if ps == nil {
		ps = []Port{}
	}
	return ps, nil
}

// ParentPID is not needed off Linux: the agent runs jobs in a VM or
// container there, and on a macOS host every process belongs to the host.
func ParentPID(int) int { return 0 }
