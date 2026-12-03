//go:build unix

package browser

import (
	"fmt"
	"os"
	"os/exec"
	osuser "os/user"
	"strconv"
	"syscall"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
)

func credential(name string) (*syscall.Credential, error) {
	if name == "" {
		return nil, nil
	}
	u, err := osuser.Lookup(name)
	if err != nil {
		return nil, fmt.Errorf("the %s user does not exist in this image: %w", name, err)
	}
	uid, _ := strconv.ParseUint(u.Uid, 10, 32)
	gid, _ := strconv.ParseUint(u.Gid, 10, 32)
	cred := &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}
	if gids, err := u.GroupIds(); err == nil {
		for _, g := range gids {
			if n, err := strconv.ParseUint(g, 10, 32); err == nil {
				cred.Groups = append(cred.Groups, uint32(n))
			}
		}
	}
	return cred, nil
}

func start(cfg Config, s spec) (*child, error) {
	cmd := exec.Command(s.argv[0], s.argv[1:]...)
	cmd.Env = s.env
	cmd.Dir = "/"
	if _, err := os.Stat(cfg.ProfileDir); err == nil {
		cmd.Dir = cfg.ProfileDir
	}
	cred, err := credential(cfg.User)
	if err != nil {
		return nil, err
	}
	// Own process group, so ending the program takes its helpers (Chromium's renderers) with it.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Credential: cred}
	cmd.ExtraFiles = s.extra
	// Whatever the browser, the display and the encoder complain about goes to the VM console, where the
	// host captures it with the agent's own log.
	cmd.Stderr = os.Stderr
	c := &child{done: make(chan struct{})}
	if s.stdout {
		out, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		c.stdout = out
	}
	if err := children.Start(cmd); err != nil {
		return nil, err
	}
	c.pid = cmd.Process.Pid
	c.signal = func(name string) {
		sig := syscall.SIGKILL
		if name == "TERM" {
			sig = syscall.SIGTERM
		}
		if err := syscall.Kill(-c.pid, sig); err != nil {
			_ = syscall.Kill(c.pid, sig)
		}
	}
	go func() {
		if err := children.Wait(cmd); err != nil && cfg.Log != nil {
			if _, exited := err.(*exec.ExitError); !exited {
				cfg.Log("browser: waiting for process %d failed: %v", c.pid, err)
			}
		}
		close(c.done)
	}()
	return c, nil
}

// prepareProfile makes the profile folder, owned by the browser's user, on the data disk.
func (m *Manager) prepareProfile() error {
	// The X server runs as the browser's user and cannot make this folder itself.
	if m.cfg.XvfbCmd == nil {
		_ = os.MkdirAll("/tmp/.X11-unix", 0o1777)
		_ = os.Chmod("/tmp/.X11-unix", 0o1777)
	}
	dir := m.cfg.ProfileDir
	if m.cfg.PersistDir != "" {
		if err := os.MkdirAll(m.cfg.PersistDir, 0o700); err != nil {
			return err
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		if err := bindMount(m.cfg.PersistDir, dir); err != nil {
			return err
		}
		if err := m.own(m.cfg.PersistDir); err != nil {
			return err
		}
	} else if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return m.own(dir)
}

func (m *Manager) own(path string) error {
	cred, err := credential(m.cfg.User)
	if err != nil || cred == nil {
		return err
	}
	return os.Chown(path, int(cred.Uid), int(cred.Gid))
}
