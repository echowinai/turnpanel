//go:build linux

package sandbox

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// unpackedMarker is written last into an unpacked root file system, so a half-made one is never used.
const unpackedMarker = ".tp-unpacked"

// The marker's content names the image it came from, so a rebuilt image under the same name unpacks again.
func imageStamp(image string) (string, error) {
	st, err := os.Stat(image)
	if err != nil {
		return "", fmt.Errorf("the base image %s: %w", image, err)
	}
	return fmt.Sprintf("%d %d\n", st.Size(), st.ModTime().UnixNano()), nil
}

// EnsureRootfs unpacks the base image into its folder once (space-runtime.md section 9.2, item 3). Spaces
// starting together wait for the first to finish.
func EnsureRootfs(image, rootfs string, logger *log.Logger) error {
	stamp, err := imageStamp(image)
	if err != nil {
		return err
	}
	if b, err := os.ReadFile(filepath.Join(rootfs, unpackedMarker)); err == nil && string(b) == stamp {
		return nil
	}
	lock, err := os.OpenFile(rootfs+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	if b, err := os.ReadFile(filepath.Join(rootfs, unpackedMarker)); err == nil && string(b) == stamp {
		return nil
	}
	tool := "debugfs"
	if strings.HasSuffix(image, ".tar.gz") {
		tool = "tar"
	}
	extractor, err := findProgram(tool)
	if err != nil {
		if tool == "tar" {
			return fmt.Errorf("rootfs archive needs GNU tar: %w", err)
		}
		return &Unavailable{"debugfs_missing", "debugfs isn't installed, so the base image can't be unpacked for containers. Install e2fsprogs."}
	}
	logger.Printf("unpacking %s for containers", filepath.Base(image))
	tmp := fmt.Sprintf("%s.tmp-%d", rootfs, os.Getpid())
	if err := os.Mkdir(tmp, 0o755); err != nil {
		return err
	}
	if code, err := runOp("unpack", extractor, image, tmp); err != nil || code != 0 {
		_, _ = runOp("remove", tmp)
		return fmt.Errorf("unpacking %s failed (exit %d): %v", image, code, err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "usr/lib/turnpanel/tp-guest")); err != nil {
		_, _ = runOp("remove", tmp)
		return fmt.Errorf("%s doesn't hold a TurnPanel base image: there is no /usr/lib/turnpanel/tp-guest in it", image)
	}
	if err := os.WriteFile(filepath.Join(tmp, unpackedMarker), []byte(stamp), 0o644); err != nil {
		return err
	}
	if _, err := os.Stat(rootfs); err == nil {
		old := fmt.Sprintf("%s.old-%d", rootfs, os.Getpid())
		if err := os.Rename(rootfs, old); err != nil {
			return err
		}
		defer func() { _, _ = runOp("remove", old) }()
	}
	return os.Rename(tmp, rootfs)
}

// runOp runs one of the operations below in a user namespace, where the subordinate uids that own a
// container's files are this account's to use.
func runOp(args ...string) (int, error) {
	cmd, err := spawn("op", syscall.CLONE_NEWNS, append([]string{"op"}, args...), []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}, nil, os.Stdout, os.Stderr, nil)
	if err != nil {
		return 1, err
	}
	err = cmd.Wait()
	return exitStatus(err), err
}

// op is the namespaced side of runOp: root inside the user namespace.
func op(args []string) int {
	if len(args) == 0 {
		return 2
	}
	switch args[0] {
	case "unpack":
		// debugfs restores each file's owner, which only works here.
		cmd := exec.Command(args[1], "-R", "rdump / "+args[3], args[2])
		if strings.HasSuffix(args[2], ".tar.gz") {
			cmd = exec.Command(args[1], "--numeric-owner", "--same-owner", "-xzpf", args[2], "-C", args[3])
		}
		cmd.Stdout = nil
		var stderr strings.Builder
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			fmt.Fprintln(os.Stderr, err, stderr.String())
			return 1
		}
		return 0
	case "remove":
		if err := os.RemoveAll(args[1]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	case "usage":
		total := diskUsage(args[1])
		fmt.Println(total)
		return 0
	case "userns":
		return usernsStage(args[1:])
	case "probe":
		// Root inside, with a mount namespace of its own: mounting proves the capabilities are real (Ubuntu's
		// AppArmor restriction gives a namespace without them).
		dir, err := os.MkdirTemp("", "tp-probe-")
		if err != nil {
			return 1
		}
		defer os.Remove(dir)
		if err := syscall.Mount("tmpfs", dir, "tmpfs", 0, "size=16k"); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		_ = syscall.Unmount(dir, 0)
		return 0
	}
	return 2
}

// Probe is what `--probe` prints: whether this machine can run containers, and with limits.
type ProbeResult struct {
	Containers bool   `json:"containers"`
	Reason     string `json:"reason,omitempty"`
	Message    string `json:"message,omitempty"`
	Limits     bool   `json:"limits"`
	// UserNamespaces says the service account can make mapped user namespaces, which VMs use too (RunVMM).
	UserNamespaces bool `json:"userNamespaces"`
}

func Probe() ProbeResult {
	r := ProbeResult{Limits: CanLimit()}
	no := func(err error) ProbeResult {
		var u *Unavailable
		if errors.As(err, &u) {
			r.Reason, r.Message = u.Reason, u.Msg
		} else {
			r.Reason, r.Message = "no_user_namespaces", err.Error()
		}
		return r
	}
	if _, err := hostMappings(); err != nil {
		return no(err)
	}
	if os.Geteuid() != 0 {
		for _, p := range []string{"newuidmap", "newgidmap"} {
			if _, err := findProgram(p); err != nil {
				return no(&Unavailable{"no_newuidmap", p + " isn't installed (the uidmap package on Debian and Ubuntu, shadow-utils on Fedora)"})
			}
		}
	}
	if code, err := runOp("probe"); err != nil || code != 0 {
		var u *Unavailable
		if errors.As(err, &u) {
			return no(err)
		}
		return no(&Unavailable{"no_user_namespaces", "a user namespace was made but had no capabilities in it (on Ubuntu, AppArmor restricts them: install TurnPanel's AppArmor profile)"})
	}
	// Enough for VMs (RunVMM); containers need the rest too.
	r.UserNamespaces = true
	if _, err := findProgram("debugfs"); err != nil {
		return no(&Unavailable{"debugfs_missing", "debugfs isn't installed. Install e2fsprogs."})
	}
	if syscall.Access("/dev/net/tun", 6) != nil {
		return no(&Unavailable{"no_tun", "the service account can't open /dev/net/tun, which gives each container its network card. Load the tun module and make /dev/net/tun readable and writable by everyone (mode 0666, as most distributions ship it)."})
	}
	r.Containers = true
	return r
}

// Main is turnpanel-sandbox's command line (cmd/turnpanel-sandbox).
func Main(args []string) int {
	if stage, ok := enterStage(); ok {
		switch stage {
		case "container":
			err := containerInit()
			fmt.Fprintln(os.Stderr, "turnpanel-sandbox:", err)
			var r *Refusal
			if errors.As(err, &r) {
				return 3
			}
			return 1
		case "op":
			return op(args[1:])
		case "vmm":
			return vmmStage(args[1:])
		}
		return 2
	}
	logger := log.New(os.Stderr, "turnpanel-sandbox: ", 0)
	fail := func(code int, err error) int {
		logger.Print(err)
		return code
	}
	switch {
	case len(args) == 1 && args[0] == "--probe":
		b, _ := json.Marshal(Probe())
		fmt.Println(string(b))
		return 0
	case len(args) == 2 && args[0] == "--check":
		cfg, err := Load(args[1])
		if err != nil {
			return fail(2, err)
		}
		for _, s := range cfg.Shares {
			if _, err := CheckShare(s, cfg.Protected); err != nil {
				return fail(3, err)
			}
		}
		return 0
	case len(args) == 1 && args[0] == "release-cgroups":
		if err := ReleaseCgroups(); err != nil {
			return fail(1, err)
		}
		return 0
	case len(args) == 2 && args[0] == "relimit":
		if err := Relimit(args[1]); err != nil {
			return fail(1, err)
		}
		return 0
	case len(args) == 2 && args[0] == "cleanup":
		if err := CleanupCgroup(args[1]); err != nil {
			return fail(1, err)
		}
		return 0
	case len(args) == 2 && args[0] == "remove":
		if code, err := runOp("remove", args[1]); err != nil || code != 0 {
			return fail(1, fmt.Errorf("removing %s: %v", args[1], err))
		}
		return 0
	case len(args) >= 1 && args[0] == "userns":
		spec, argv, err := ParseUserns(args[1:])
		if err != nil {
			return fail(2, fmt.Errorf("userns: %v", err))
		}
		code, err := RunUserns(spec, argv)
		if err != nil {
			return fail(1, fmt.Errorf("userns: %v", err))
		}
		return code
	case len(args) == 2 && args[0] == "usage":
		code, err := runOp("usage", args[1])
		if err != nil || code != 0 {
			return fail(1, fmt.Errorf("measuring %s: %v", args[1], err))
		}
		return 0
	case len(args) == 3 && args[0] == "vmm":
		code, err := RunVMM(args[1], args[2], logger)
		if err != nil {
			logger.Print(err)
		}
		return code
	case len(args) == 3 && args[0] == "unpack":
		if err := EnsureRootfs(args[1], args[2], logger); err != nil {
			return fail(1, err)
		}
		return 0
	case len(args) == 1 && !strings.HasPrefix(args[0], "-"):
		code, err := Run(args[0], logger)
		if err != nil {
			logger.Print(err)
		}
		return code
	}
	fmt.Fprintln(os.Stderr, "usage: turnpanel-sandbox <config.json> | --check <config.json> | --probe | vmm <turnpanel-vmm> <vm.json> | unpack <image> <folder> | remove <folder> | usage <folder> | userns [--bind <source>:<target>]... [--chdir <dir>] -- <program> [args...]")
	return 2
}

// diskUsage counts allocated blocks, as du does, without following symlinks.
func diskUsage(root string) int64 {
	var total int64
	type fileID struct{ device, inode uint64 }
	seen := make(map[fileID]struct{})
	_ = filepath.WalkDir(root, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if info, err := d.Info(); err == nil {
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				// Linked dependency trees can name the same blocks millions of times.
				if st.Nlink > 1 && !d.IsDir() {
					key := fileID{uint64(st.Dev), st.Ino}
					if _, ok := seen[key]; ok {
						return nil
					}
					seen[key] = struct{}{}
				}
				total += st.Blocks * 512
			}
		}
		return nil
	})

	return total
}
