//go:build linux

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// A namespaced stage of this program runs in two steps. It is started in a new user namespace with no ids
// mapped, waits on fd 3 until the parent has mapped them, then starts itself again: only a program started
// as root inside the namespace has root's capabilities there.
const (
	stageVar  = "TP_SANDBOX_STAGE"
	mappedVar = "TP_SANDBOX_MAPPED"
	syncFd    = 3
)

// spawn starts this program at `stage` in a new user namespace and the namespaces in `flags`, maps the
// ids, runs `beforeGo` with the child's pid (a cgroup to join), then lets the child carry on.
func spawn(stage string, flags uintptr, args []string, env []string, extra []*os.File, stdout, stderr *os.File, beforeGo func(pid int) error) (*exec.Cmd, error) {
	return spawnWith(stage, flags, args, env, extra, nil, stdout, stderr, beforeGo)
}

// spawnWith is spawn with the child's stdin (nil for none).
func spawnWith(stage string, flags uintptr, args []string, env []string, extra []*os.File, stdin, stdout, stderr *os.File, beforeGo func(pid int) error) (*exec.Cmd, error) {
	maps, err := hostMappings()
	if err != nil {
		return nil, err
	}
	syncR, syncW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer syncW.Close()
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(self, args...)
	cmd.Env = append(append([]string{}, env...), stageVar+"="+stage)
	cmd.ExtraFiles = append([]*os.File{syncR}, extra...)
	if stdin != nil {
		cmd.Stdin = stdin
	}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags: syscall.CLONE_NEWUSER | flags,
		// The container dies with its helper: nothing is left running that nobody supervises.
		Pdeathsig: syscall.SIGKILL,
	}
	if err := cmd.Start(); err != nil {
		syncR.Close()
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOSPC) {
			return nil, &Unavailable{"no_user_namespaces", fmt.Sprintf("this system doesn't let the service account make user namespaces (%v)", err)}
		}
		return nil, err
	}
	syncR.Close()
	fail := func(err error) (*exec.Cmd, error) {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	if beforeGo != nil {
		if err := beforeGo(cmd.Process.Pid); err != nil {
			return fail(err)
		}
	}
	if err := writeMappings(cmd.Process.Pid, maps); err != nil {
		return fail(err)
	}
	if _, err := syncW.Write([]byte{1}); err != nil {
		return fail(err)
	}
	return cmd, nil
}

// enterStage is the first thing a namespaced stage does: wait for its ids, then start again as root inside.
// It returns only in the second run, with the stage's name.
func enterStage() (string, bool) {
	stage := os.Getenv(stageVar)
	if stage == "" {
		return "", false
	}
	if os.Getenv(mappedVar) == "" {
		sync := os.NewFile(syncFd, "sync")
		b := make([]byte, 1)
		if n, _ := sync.Read(b); n != 1 {
			// The parent gave up before mapping us.
			os.Exit(125)
		}
		sync.Close()
		self, err := os.Executable()
		if err == nil {
			err = syscall.Exec(self, os.Args, append(os.Environ(), mappedVar+"=1"))
		}
		fmt.Fprintln(os.Stderr, "turnpanel-sandbox: could not start again inside the namespace:", err)
		os.Exit(125)
	}
	return stage, true
}

type mappings struct {
	uid, gid []IDMap
}

// hostMappings are root inside as this account, and 1 to 65535 inside on its subordinate ranges. As root
// (a test inside a VM) the ranges come from root's lines in /etc/subuid, or 100000 onwards.
func hostMappings() (mappings, error) {
	uid, gid := uint32(os.Geteuid()), uint32(os.Getegid())
	name := strconv.Itoa(int(uid))
	if u, err := user.LookupId(name); err == nil {
		name = u.Username
	}
	read := func(file string, id uint32) (uint32, bool) {
		b, err := os.ReadFile(file)
		if err != nil {
			return 0, false
		}
		return FindSubIDs(string(b), name, id)
	}
	su, okU := read("/etc/subuid", uid)
	sg, okG := read("/etc/subgid", uid)
	if uid == 0 {
		if !okU {
			su = 100000
		}
		if !okG {
			sg = 100000
		}
	} else if !okU || !okG {
		return mappings{}, &Unavailable{"no_subids", fmt.Sprintf("the account %s has no subordinate uids and gids in /etc/subuid and /etc/subgid (it needs %d of each)", name, IDCount)}
	}
	return mappings{uid: Mappings(uid, su), gid: Mappings(gid, sg)}, nil
}

func writeMappings(pid int, m mappings) error {
	if os.Geteuid() == 0 {
		for file, maps := range map[string][]IDMap{"uid_map": m.uid, "gid_map": m.gid} {
			if err := os.WriteFile(fmt.Sprintf("/proc/%d/%s", pid, file), []byte(MapFile(maps)), 0); err != nil {
				return fmt.Errorf("writing %s: %w", file, err)
			}
		}
		return nil
	}
	for prog, maps := range map[string][]IDMap{"newuidmap": m.uid, "newgidmap": m.gid} {
		path, err := findProgram(prog)
		if err != nil {
			return &Unavailable{"no_newuidmap", prog + " isn't installed (the uidmap package on Debian and Ubuntu, shadow-utils on Fedora)"}
		}
		out, err := exec.Command(path, append([]string{strconv.Itoa(pid)}, MapArgs(maps)...)...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("%s: %w: %s", prog, err, strings.TrimSpace(string(out)))
		}
	}
	return nil
}

// findProgram looks in the system folders first, then PATH.
func findProgram(name string) (string, error) {
	for _, dir := range []string{"/usr/bin", "/usr/sbin", "/bin", "/sbin"} {
		p := filepath.Join(dir, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p, nil
		}
	}
	return exec.LookPath(name)
}
