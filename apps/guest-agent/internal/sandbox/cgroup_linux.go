//go:build linux

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const cgroupRoot = "/sys/fs/cgroup"

var errNoCgroupV2 = errors.New("this machine doesn't use cgroup v2")

var errNoDelegation = errors.New("the service's cgroup isn't delegated to it (Delegate=yes), so the container runs without limits")

// serviceCgroup is the cgroup the service was given: the helper's own, or its parent when the server was
// already moved into `server` there.
func serviceCgroup() (string, error) {
	b, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(b), "\n") {
		if rel, ok := strings.CutPrefix(line, "0::"); ok {
			dir := filepath.Join(cgroupRoot, rel)
			if filepath.Base(dir) == "server" {
				dir = filepath.Dir(dir)
			}
			return dir, nil
		}
	}
	return "", errNoCgroupV2
}

func writable(path string) bool {
	return syscall.Access(path, 2) == nil
}

// CanLimit says whether containers here would get limits, without changing anything.
func CanLimit() bool {
	root, err := serviceCgroup()
	return err == nil && writable(filepath.Join(root, "cgroup.subtree_control")) && writable(filepath.Join(root, "cgroup.procs"))
}

// prepareCgroup makes `<service>/spaces/<spaceId>` with the space's limits and returns it. A cgroup with
// processes can't hand controllers to its children, so whatever runs in the service's own cgroup (the
// server, this helper) moves to `<service>/server` first.
func prepareCgroup(spaceID string, vcpus, memoryMiB int) (string, error) {
	root, err := serviceCgroup()
	if err != nil {
		return "", err
	}
	if !CanLimit() {
		return "", errNoDelegation
	}
	server := filepath.Join(root, "server")
	if err := os.MkdirAll(server, 0o755); err != nil {
		return "", err
	}
	if procs, err := os.ReadFile(filepath.Join(root, "cgroup.procs")); err == nil {
		for _, pid := range strings.Fields(string(procs)) {
			// A process that ended meanwhile is not an error.
			_ = os.WriteFile(filepath.Join(server, "cgroup.procs"), []byte(pid), 0)
		}
	}
	avail, _ := os.ReadFile(filepath.Join(root, "cgroup.controllers"))
	var enable []string
	for _, c := range []string{"cpu", "memory", "pids"} {
		if strings.Contains(" "+strings.TrimSpace(string(avail))+" ", " "+c+" ") {
			enable = append(enable, "+"+c)
		}
	}
	spaces := filepath.Join(root, "spaces")
	if err := os.MkdirAll(spaces, 0o755); err != nil {
		return "", err
	}
	for _, dir := range []string{root, spaces} {
		if err := os.WriteFile(filepath.Join(dir, "cgroup.subtree_control"), []byte(strings.Join(enable, " ")), 0); err != nil {
			return "", fmt.Errorf("turning on the %s controllers in %s: %w", strings.Join(enable, " "), dir, err)
		}
	}
	dir := filepath.Join(spaces, spaceID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	for file, value := range Limits(vcpus, memoryMiB) {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(value), 0); err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("setting %s: %w", file, err)
		}
	}
	return dir, nil
}

// ReleaseCgroups turns the controllers off again in `<service>/spaces` and `<service>`, leaving every process where
// it is. With them on, systemd can't start the service again while a container outlives the server (KillMode=process):
// it fails with "Device or resource busy". Containers still running lose their limits until Relimit or their next start.
func ReleaseCgroups() error {
	root, err := serviceCgroup()
	if err != nil {
		return err
	}
	return releaseCgroupsAt(root)
}

func releaseCgroupsAt(root string) error {
	// Children before parents: a controller a child still hands on can't be turned off above it.
	for _, dir := range []string{filepath.Join(root, "spaces"), root} {
		file := filepath.Join(dir, "cgroup.subtree_control")
		on, err := os.ReadFile(file)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		var off []string
		for _, c := range strings.Fields(string(on)) {
			off = append(off, "-"+c)
		}
		if len(off) == 0 {
			continue
		}
		if err := os.WriteFile(file, []byte(strings.Join(off, " ")), 0); err != nil {
			return fmt.Errorf("turning off the controllers in %s: %w", dir, err)
		}
	}
	return nil
}

// Relimit gives a container that kept running across a server restart its cgroup limits back, which
// ReleaseCgroups took away. Nothing to do where containers get no limits.
func Relimit(configPath string) error {
	cfg, err := Load(configPath)
	if err != nil {
		return err
	}
	if !CanLimit() {
		return nil
	}
	_, err = prepareCgroup(cfg.SpaceID, capped(cfg, cfg.Vcpus), capped(cfg, cfg.MemoryMiB))
	return err
}

// CleanupCgroup removes the space's delegated group after its helper has stopped.
func CleanupCgroup(spaceID string) error {
	if !tagName.MatchString(spaceID) {
		return fmt.Errorf("invalid space name %q", spaceID)
	}
	root, err := serviceCgroup()
	if errors.Is(err, errNoCgroupV2) {
		return nil
	}
	if err != nil {
		return err
	}
	return cleanupCgroupAt(filepath.Join(root, "spaces", spaceID))
}

func cleanupCgroupAt(dir string) error {
	endCgroupLeftovers(dir, func(pid int) { _ = syscall.Kill(pid, syscall.SIGKILL) })
	if err := os.Remove(dir); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("removing the container's process group: %w", err)
	}
	return nil
}

func joinCgroup(dir string, pid int) error {
	return os.WriteFile(filepath.Join(dir, "cgroup.procs"), []byte(strconv.Itoa(pid)), 0)
}
