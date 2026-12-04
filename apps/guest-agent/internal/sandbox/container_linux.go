//go:build linux

package sandbox

import (
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	configVar  = "TP_SANDBOX_CONFIG"
	guestToken = "TP_GUEST_TOKEN"
	tapFd      = 4
)

// Run starts the container a config describes and returns its guest agent's exit status when it ends.
func Run(configPath string, logger *log.Logger) (int, error) {
	cfg, err := Load(configPath)
	if err != nil {
		return 2, err
	}
	for _, s := range cfg.Shares {
		if _, err := CheckShare(s, cfg.Protected); err != nil {
			return 3, err
		}
	}
	token := os.Getenv(TokenVar)
	_ = os.Unsetenv(TokenVar)
	if token == "" {
		return 2, errors.New(TokenVar + " is not set; the server passes the boot token through the environment")
	}
	if err := EnsureRootfs(cfg.Image, cfg.Rootfs, logger); err != nil {
		return 1, err
	}
	for _, s := range cfg.Shares {
		if s.Kind == "space" {
			// The server keeps reaching TurnPanel's files whoever makes them inside (space-runtime.md 9.3).
			if err := syscall.Setxattr(s.Path, ACLXattr, DefaultACL(uint32(os.Geteuid())), 0); err != nil {
				logger.Printf("could not give %s a default ACL (%v); files members make there may be theirs alone", s.Path, err)
			}
		}
	}
	cg, err := prepareCgroup(cfg.SpaceID, capped(cfg, cfg.Vcpus), capped(cfg, cfg.MemoryMiB))
	if err != nil {
		logger.Printf("no limits for this container: %v", err)
		cg = ""
	}
	if cg != "" {
		if n := endCgroupLeftovers(cg, func(pid int) { _ = syscall.Kill(pid, syscall.SIGKILL) }); n > 0 {
			logger.Printf("ended %d processes an earlier run of this space left behind", n)
		}
		defer os.Remove(cg)
		if cfg.Uncapped {
			stopReclaim := make(chan struct{})
			defer close(stopReclaim)
			go reclaimContainerCache(cg, stopReclaim, logger)
		}
	}

	console, err := os.OpenFile(cfg.Console, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return 1, err
	}
	defer console.Close()
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return 1, err
	}
	ours, theirs := os.NewFile(uintptr(pair[0]), "tap-parent"), os.NewFile(uintptr(pair[1]), "tap-child")
	defer ours.Close()

	flags := uintptr(syscall.CLONE_NEWNS | syscall.CLONE_NEWPID | syscall.CLONE_NEWNET | syscall.CLONE_NEWUTS | syscall.CLONE_NEWIPC)
	env := []string{configVar + "=" + configPath, guestToken + "=" + token, "PATH=/usr/sbin:/usr/bin:/sbin:/bin"}
	cmd, err := spawn("container", flags, []string{"container"}, env, []*os.File{theirs}, console, console, func(pid int) error {
		if cg == "" {
			return nil
		}
		return joinCgroup(cg, pid)
	})
	theirs.Close()
	if err != nil {
		return 1, err
	}

	got := make(chan int, 1)
	go func() {
		fd, err := recvFd(ours)
		if err != nil {
			logger.Printf("network: %v", err)
			fd = -1
		}
		got <- fd
	}()
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	select {
	case fd := <-got:
		if fd >= 0 {
			if err := pump(fd, cfg.Network.Socket, cfg.Network.Local, logger.Printf); err != nil {
				_ = cmd.Process.Kill()
				<-exited
				return 1, err
			}
		}
	case err := <-exited:
		return exitStatus(err), fmt.Errorf("the container ended while starting; see %s", cfg.Console)
	case <-time.After(60 * time.Second):
		_ = cmd.Process.Kill()
		<-exited
		return 1, errors.New("the container didn't set up its network card within 60 seconds")
	}

	// A stop: the guest agent (PID 1) ends everything inside when told; a second signal, or 10 seconds, kills it.
	sigs := make(chan os.Signal, 2)
	signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT)
	for {
		select {
		case err := <-exited:
			_ = os.Remove(cfg.Network.Local)
			return exitStatus(err), nil
		case <-sigs:
			_ = cmd.Process.Signal(syscall.SIGTERM)
			go func() {
				time.Sleep(10 * time.Second)
				_ = cmd.Process.Kill()
			}()
		}
	}
}

func exitStatus(err error) int {
	if err == nil {
		return 0
	}
	var exit interface{ ExitCode() int }
	if errors.As(err, &exit) && exit.ExitCode() >= 0 {
		return exit.ExitCode()
	}
	return 1
}

// containerInit runs as root inside the new namespaces, as PID 1: it builds the root file system, makes
// the network card, enters the root, locks the process down and becomes the guest agent.
func containerInit() error {
	runtime.LockOSThread()
	_ = syscall.Close(syncFd)
	cfg, err := Load(os.Getenv(configVar))
	if err != nil {
		return err
	}
	token := os.Getenv(guestToken)
	// The cgroup namespace is made here, not at clone: by now the helper has moved this process into the
	// space's cgroup, which becomes the namespace's root, so the container sees its own limits.
	if err := syscall.Unshare(syscall.CLONE_NEWCGROUP); err != nil {
		return fmt.Errorf("a cgroup namespace: %w", err)
	}
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		return fmt.Errorf("make mounts private: %w", err)
	}
	root := cfg.Rootfs
	if err := bind(root, root, true, true); err != nil {
		return fmt.Errorf("the root file system: %w", err)
	}
	if err := bind(cfg.Data, filepath.Join(root, "data"), false, true); err != nil {
		return fmt.Errorf("the data folder: %w", err)
	}
	if err := tmpfs(filepath.Join(root, "mnt"), "mode=0755,size=1m"); err != nil {
		return err
	}
	for _, s := range cfg.Shares {
		target := filepath.Join(root, "space")
		if s.Kind == "granted" {
			target = filepath.Join(root, "mnt", s.Tag)
			if err := os.Mkdir(target, 0o755); err != nil {
				return err
			}
		}
		if err := bindShare(s, cfg.Protected, target); err != nil {
			return err
		}
	}
	if err := makeDev(filepath.Join(root, "dev"), cfg.GuestSocket); err != nil {
		return fmt.Errorf("/dev: %w", err)
	}
	mac, err := net.ParseMAC(cfg.Network.Mac)
	if err != nil {
		return err
	}
	fd, err := makeTap(mac)
	if err != nil {
		return err
	}
	parent := os.NewFile(tapFd, "tap")
	if err := sendFd(parent, fd); err != nil {
		return fmt.Errorf("hand the network card to the helper: %w", err)
	}
	_ = syscall.Close(fd)
	parent.Close()

	// /proc and /sys go in before the root changes, while the host's are still in this namespace: the kernel lets a
	// user namespace mount its own only when it can see one that is wholly visible (runc and crun do the same).
	if err := mountKernelFiles(root); err != nil {
		return err
	}
	if err := enterRoot(root); err != nil {
		return err
	}

	if err := lockDown(); err != nil {
		return err
	}
	env := []string{guestToken + "=" + token}
	for k, v := range cfg.Env {
		env = append(env, k+"="+v)
	}
	argv := append([]string{cfg.Exec.Path}, cfg.Exec.Args...)
	return syscall.Exec(cfg.Exec.Path, argv, env)
}

// mountKernelFiles gives the container its own /proc, a read-only /sys and its own cgroup under root.
func mountKernelFiles(root string) error {
	const flags = syscall.MS_NOSUID | syscall.MS_NODEV | syscall.MS_NOEXEC
	proc := filepath.Join(root, "proc")
	if err := syscall.Mount("proc", proc, "proc", flags, ""); err != nil {
		if errors.Is(err, syscall.EPERM) {
			return fmt.Errorf("mount /proc: %w. Parts of the service's own /proc are covered, which the kernel doesn't allow for a container: turn off ProtectKernelTunables (and ProtectProc, ProcSubset) for the service, as install.sh's turnpanel.service.d/containers.conf does", err)
		}
		return fmt.Errorf("mount /proc: %w", err)
	}
	sys := filepath.Join(root, "sys")
	if err := syscall.Mount("sysfs", sys, "sysfs", flags|syscall.MS_RDONLY, ""); err != nil {
		// A host /sys with mounts the kernel won't let a namespace see past: the host's own, read-only, instead
		// (podman's fallback). Its mounts below come with it, so the host's cgroups are covered next.
		if err := bind("/sys", sys, true, true); err != nil {
			return fmt.Errorf("mount /sys: %w", err)
		}
	}
	// The container's own cgroup, so the agent can read its limits; where the kernel refuses it, an empty folder,
	// so the host's cgroups (the service's own among them) are never reachable from inside.
	cgroup := filepath.Join(sys, "fs", "cgroup")
	if err := syscall.Mount("cgroup2", cgroup, "cgroup2", flags, ""); err != nil {
		if err := syscall.Mount("tmpfs", cgroup, "tmpfs", flags|syscall.MS_RDONLY, "size=4k,mode=0555"); err != nil {
			return fmt.Errorf("cover the host's cgroups: %w", err)
		}
	}
	return nil
}

// lockedFlags are the flags of the mount holding path that a user namespace may not clear on a remount.
func lockedFlags(path string) uintptr {
	var st syscall.Statfs_t
	if syscall.Statfs(path, &st) != nil {
		return 0
	}
	var f uintptr
	for bit, ms := range map[int64]uintptr{
		1: syscall.MS_RDONLY, 2: syscall.MS_NOSUID, 4: syscall.MS_NODEV, 8: syscall.MS_NOEXEC,
		1024: syscall.MS_NOATIME, 2048: syscall.MS_NODIRATIME, 4096: syscall.MS_RELATIME,
	} {
		if int64(st.Flags)&bit != 0 {
			f |= ms
		}
	}
	return f
}

// bind mounts source on target, then remounts it read-only and without set-user-ID files or devices as asked,
// keeping the flags the original mount has.
func bind(source, target string, readOnly, noSuid bool) error {
	if err := syscall.Mount(source, target, "", syscall.MS_BIND|syscall.MS_REC, ""); err != nil {
		return fmt.Errorf("bind %s on %s: %w", source, target, err)
	}
	flags := uintptr(syscall.MS_REMOUNT|syscall.MS_BIND) | lockedFlags(target)
	if readOnly {
		flags |= syscall.MS_RDONLY
	}
	if noSuid {
		flags |= syscall.MS_NOSUID | syscall.MS_NODEV
	}
	if err := syscall.Mount("", target, "", flags, ""); err != nil {
		return fmt.Errorf("remount %s: %w", target, err)
	}
	return nil
}

// bindShare checks a share again and mounts it through a handle on the folder it checked, so a link swapped
// in between can't send the mount elsewhere.
func bindShare(s Share, p Protected, target string) error {
	real, err := CheckShare(s, p)
	if err != nil {
		return err
	}
	fd, err := syscall.Open(real, oPath|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("open %s: %w", real, err)
	}
	defer syscall.Close(fd)
	handle := fmt.Sprintf("/proc/self/fd/%d", fd)
	if now, err := os.Readlink(handle); err != nil || now != real {
		return &Refusal{fmt.Sprintf("The folder %s changed while it was being shared, so it was refused.", real)}
	}
	return bind(handle, target, s.ReadOnly, true)
}

func tmpfs(target, opts string) error {
	if err := syscall.Mount("tmpfs", target, "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, opts); err != nil {
		return fmt.Errorf("mount a tmpfs on %s: %w", target, err)
	}
	return nil
}

// makeDev gives the container a small /dev of its own: the harmless devices, the tap device, a private
// devpts, shared memory, and the guest socket.
func makeDev(dev, guestSocket string) error {
	if err := syscall.Mount("tmpfs", dev, "tmpfs", syscall.MS_NOSUID|syscall.MS_NOEXEC, "mode=0755,size=4m"); err != nil {
		return err
	}
	for _, d := range []string{"pts", "shm", "net"} {
		if err := os.Mkdir(filepath.Join(dev, d), 0o755); err != nil {
			return err
		}
	}
	for _, n := range []string{"null", "zero", "full", "random", "urandom", "tty", "net/tun"} {
		target := filepath.Join(dev, n)
		if err := touch(target); err != nil {
			return err
		}
		if err := syscall.Mount("/dev/"+n, target, "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("/dev/%s: %w", n, err)
		}
	}
	if err := syscall.Mount("devpts", filepath.Join(dev, "pts"), "devpts", syscall.MS_NOSUID|syscall.MS_NOEXEC, "newinstance,ptmxmode=0666,mode=0620"); err != nil {
		return fmt.Errorf("devpts: %w", err)
	}
	if err := tmpfs(filepath.Join(dev, "shm"), "mode=1777"); err != nil {
		return err
	}
	for name, to := range map[string]string{
		"ptmx": "pts/ptmx", "fd": "/proc/self/fd", "stdin": "/proc/self/fd/0", "stdout": "/proc/self/fd/1", "stderr": "/proc/self/fd/2",
	} {
		if err := os.Symlink(to, filepath.Join(dev, name)); err != nil {
			return err
		}
	}
	// The socket's folder, not the socket: a server that starts again (and takes the container over) listens on a
	// new socket at the same path, which a bind mount of the old one would never reach. Read-only, since connecting
	// needs no write access to the mount.
	host := filepath.Join(dev, guestSocketDir)
	if err := os.Mkdir(host, 0o700); err != nil {
		return err
	}
	if err := syscall.Mount(filepath.Dir(guestSocket), host, "", syscall.MS_BIND, ""); err != nil {
		return fmt.Errorf("the guest socket's folder: %w", err)
	}
	if err := syscall.Mount("", host, "", syscall.MS_BIND|syscall.MS_REMOUNT|syscall.MS_RDONLY|syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, ""); err != nil {
		return fmt.Errorf("the guest socket's folder: %w", err)
	}
	sock := filepath.Join(dev, strings.TrimPrefix(GuestSocketInside, "/dev/"))
	return os.Symlink(filepath.Join(guestSocketDir, filepath.Base(guestSocket)), sock)
}

// GuestSocketInside is where the agent finds the host's socket (agent.ContainerSocket): a link into
// /dev/<guestSocketDir>, the host's folder that holds it.
const GuestSocketInside = "/dev/tp-guest.sock"

const guestSocketDir = "tp-host"

func touch(path string) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	return f.Close()
}

// enterRoot makes root the container's / and lets go of the host's tree.
func enterRoot(root string) error {
	if err := syscall.Chdir(root); err != nil {
		return err
	}
	if err := syscall.PivotRoot(".", "."); err != nil {
		return fmt.Errorf("pivot_root: %w", err)
	}
	if err := syscall.Unmount(".", syscall.MNT_DETACH); err != nil {
		return fmt.Errorf("let go of the host's root: %w", err)
	}
	return syscall.Chdir("/")
}

const (
	prSetNoNewPrivs        = 38
	seccompSetModeFilter   = 1
	seccompFilterFlagTsync = 1
)

// lockDown sets no_new_privs and the seccomp filter on every thread (space-runtime.md section 9.2, item 7).
func lockDown() error {
	if _, _, e := syscall.RawSyscall6(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0, 0, 0, 0); e != 0 {
		return fmt.Errorf("no_new_privs: %w", e)
	}
	prog := Filter(HostArch)
	fprog := struct {
		len    uint16
		filter *Instr
	}{uint16(len(prog)), &prog[0]}
	if _, _, e := syscall.RawSyscall(seccompSyscall, seccompSetModeFilter, seccompFilterFlagTsync, uintptr(unsafe.Pointer(&fprog))); e != 0 {
		return fmt.Errorf("seccomp: %w", e)
	}
	return nil
}

// oPath is O_PATH, which package syscall doesn't name.
const oPath = 0x200000
