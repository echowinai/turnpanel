//go:build linux

package sandbox

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

// RunVMM runs turnpanel-vmm for a VM space as root in a user namespace mapped like a container's
// (space-runtime.md section 2): libkrun's virtio-fs then has the rights to create files in /space as the
// guest's users, which an unprivileged process can't do, and each member's files belong to a host uid of
// their own. The space folder gets the container's default ACL so the server keeps reaching them. It
// returns turnpanel-vmm's exit status.
func RunVMM(vmm, configPath string, logger *log.Logger) (int, error) {
	b, err := os.ReadFile(configPath)
	if err != nil {
		return 2, err
	}
	var cfg struct {
		Shares []Share `json:"shares"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		return 2, fmt.Errorf("%s: %w", configPath, err)
	}
	for _, s := range cfg.Shares {
		if s.Kind == "space" {
			if err := syscall.Setxattr(s.Path, ACLXattr, DefaultACL(uint32(os.Geteuid())), 0); err != nil {
				logger.Printf("could not give %s a default ACL (%v); files members make there may be theirs alone", s.Path, err)
			}
		}
	}
	// The boot token and libkrun's settings pass through; this program's stage variables don't.
	var env []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, stageVar+"=") && !strings.HasPrefix(kv, mappedVar+"=") {
			env = append(env, kv)
		}
	}
	if n := endVMMLeftovers("/proc", vmm, configPath, func(pid int, sig syscall.Signal) { _ = syscall.Kill(pid, sig) }); n > 0 {
		logger.Printf("ended %d VMs an earlier run of this space left behind", n)
	}
	cmd, err := spawn("vmm", 0, []string{"vmm", vmm, configPath}, env, nil, os.Stdout, os.Stderr, nil)
	if err != nil {
		return 1, err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	sigs := make(chan os.Signal, 2)
	signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT)
	for {
		select {
		case err := <-exited:
			return exitStatus(err), nil
		case sig := <-sigs:
			_ = cmd.Process.Signal(sig)
			go func() {
				time.Sleep(10 * time.Second)
				_ = cmd.Process.Kill()
			}()
		}
	}
}

// vmmStage is the namespaced side of RunVMM: root inside, it becomes turnpanel-vmm.
func vmmStage(args []string) int {
	if len(args) != 2 {
		return 2
	}
	var env []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, stageVar+"=") && !strings.HasPrefix(kv, mappedVar+"=") {
			env = append(env, kv)
		}
	}
	err := syscall.Exec(args[0], []string{args[0], args[1]}, env)
	fmt.Fprintln(os.Stderr, "turnpanel-sandbox: could not start turnpanel-vmm:", err)
	return 1
}
