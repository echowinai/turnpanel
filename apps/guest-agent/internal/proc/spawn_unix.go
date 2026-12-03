//go:build unix

package proc

import (
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

var signals = map[string]syscall.Signal{
	"HUP": syscall.SIGHUP, "INT": syscall.SIGINT, "QUIT": syscall.SIGQUIT, "KILL": syscall.SIGKILL,
	"TERM": syscall.SIGTERM, "USR1": syscall.SIGUSR1, "USR2": syscall.SIGUSR2,
	"STOP": syscall.SIGSTOP, "CONT": syscall.SIGCONT, "WINCH": syscall.SIGWINCH,
}

func parseSignal(name string) (syscall.Signal, error) {
	n := strings.TrimPrefix(strings.ToUpper(name), "SIG")
	if s, ok := signals[n]; ok {
		return s, nil
	}
	if num, err := strconv.Atoi(name); err == nil && num > 0 && num < 65 {
		return syscall.Signal(num), nil
	}
	return 0, protocol.Errf(protocol.CodeInvalidInput, "unknown signal %q. Use a name such as SIGTERM or SIGINT.", name)
}

func spawn(r spawnRequest) (*spawned, error) {
	cmd := exec.Command(r.argv[0], r.argv[1:]...)
	cmd.Dir, cmd.Env = r.dir, r.env
	attr := &syscall.SysProcAttr{}
	if r.id.Switch {
		attr.Credential = &syscall.Credential{Uid: r.id.UID, Gid: r.id.GID, Groups: r.id.Groups}
	}
	cmd.SysProcAttr = attr

	sp := &spawned{}
	var closeAfterStart []*os.File
	if r.pty != nil {
		master, slave, err := openPty(r.id)
		if err != nil {
			return nil, protocol.Errf(protocol.CodeInternal, "could not open a terminal: %v", err)
		}
		if err := setWinsize(master, r.pty.Cols, r.pty.Rows); err != nil {
			master.Close()
			slave.Close()
			return nil, err
		}
		cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
		// The pty becomes the child's controlling terminal, which also gives it
		// its own session and process group.
		attr.Setsid, attr.Setctty = true, true
		closeAfterStart = append(closeAfterStart, slave)
		sp.out, sp.in = master, master
		sp.resize = func(c, rw uint16) error { return setWinsize(master, c, rw) }
	} else {
		outR, outW, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		inR, inW, err := os.Pipe()
		if err != nil {
			outR.Close()
			outW.Close()
			return nil, err
		}
		errR, errW, err := os.Pipe()
		if err != nil {
			outR.Close()
			outW.Close()
			inR.Close()
			inW.Close()
			return nil, err
		}
		cmd.Stdin, cmd.Stdout, cmd.Stderr = inR, outW, errW
		// Own process group so signals reach the whole tree, not only the leader.
		attr.Setpgid = true
		closeAfterStart = append(closeAfterStart, outW, errW, inR)
		sp.out, sp.err, sp.in = outR, errR, inW
	}
	if err := cmd.Start(); err != nil {
		for _, f := range closeAfterStart {
			f.Close()
		}
		sp.out.Close()
		if sp.err != nil {
			sp.err.Close()
		}
		sp.in.Close()
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			return nil, protocol.Errf(protocol.CodeInvalidInput, "could not start %q: program not found.", r.argv[0])
		}
		return nil, protocol.Errf(protocol.CodeInvalidInput, "could not start %q: %v", r.argv[0], err)
	}
	for _, f := range closeAfterStart {
		f.Close()
	}
	pid := cmd.Process.Pid
	sp.pid = pid
	sp.signal = func(name string) error {
		sig, err := parseSignal(name)
		if err != nil {
			return err
		}
		// The tree is read before the group is signalled, while the leader's
		// descendants are still its children. A negative pid addresses the
		// process group; fall back to the leader alone if the group is already
		// gone. Then every other member of the tree (processTree): background
		// jobs of a shell, which have groups of their own, and descendants that
		// left the group, so stopping a process leaves none of its own behind.
		tree := processTree(pid)
		if err := syscall.Kill(-pid, sig); err != nil {
			if err := syscall.Kill(pid, sig); err != nil && !errors.Is(err, syscall.ESRCH) && len(tree) == 0 {
				return err
			}
		}
		for _, member := range tree {
			_ = syscall.Kill(member, sig)
		}
		return nil
	}
	sp.leftovers = func() bool { return len(processTree(pid)) > 0 }
	sp.killGroup = func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }
	sp.wait = func() (*int, *string) {
		var ws syscall.WaitStatus
		if r.reaper != nil {
			ws = r.reaper.Wait(pid)
		} else {
			state, err := cmd.Process.Wait()
			if err != nil {
				return nil, nil
			}
			ws = state.Sys().(syscall.WaitStatus)
		}
		if ws.Signaled() {
			s := "SIG" + signalName(ws.Signal())
			return nil, &s
		}
		c := ws.ExitStatus()
		return &c, nil
	}
	return sp, nil
}

// signalName prefers the short names the host knows (TERM, KILL) over the
// descriptions Go gives ("terminated", "killed").
func signalName(sig syscall.Signal) string {
	for n, s := range signals {
		if s == sig {
			return n
		}
	}
	return strconv.Itoa(int(sig))
}
