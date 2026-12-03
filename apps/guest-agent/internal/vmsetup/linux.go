//go:build linux

package vmsetup

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/children"
)

// Runner runs an external command; tests replace it.
type Runner func(name string, args ...string) ([]byte, error)

func execRunner(name string, args ...string) ([]byte, error) {
	return children.CombinedOutput(exec.Command(name, args...))
}

// Mounter prepares the VM and satisfies system.Mounter.
type Mounter struct {
	Opts Options
	Log  *log.Logger
	Run  Runner
	// DataMount is where the data disk is mounted, /data by default.
	DataMount string
	// ReapplyEnv is called after the network is up when the system layer was rebuilt, so the space's packages come back.
	// It runs in the background and never fails the boot.
	ReapplyEnv func()

	rebuilt bool
}

func NewMounter(opts Options, logger *log.Logger) *Mounter {
	return &Mounter{Opts: opts, Log: logger, Run: execRunner, DataMount: "/data"}
}

const (
	spaceMount = "/space"
	spaceGroup = "space"
	runnerUser = "space-runner"
)

// containerDone are the steps turnpanel-sandbox does itself before the agent starts in a container.
var containerDone = map[string]bool{"data disk": true, "GPU": true, "granted folders": true}

// MountAll runs the whole bring-up in the order that matters: base mounts, the data disk, the
// system layer, /space and the granted folders, then the network and its rules.
func (m *Mounter) MountAll() error {
	steps := []struct {
		name string
		fn   func() error
	}{
		{"base mounts", m.baseMounts},
		{"data disk", m.dataDisk},
		{"system layer", m.systemLayer},
		{"folders on the data disk", m.dataFolders},
		{"GPU", m.gpuDevices},
		{"space folder", m.spaceFolder},
		{"granted folders", m.grantedFolders},
		{"service users", m.serviceUsers},
		{"shared files", m.sharedFiles},
		{"network", m.network},
	}
	for _, s := range steps {
		if m.Opts.Container && containerDone[s.name] {
			continue
		}
		start := time.Now()
		if err := s.fn(); err != nil {
			return fmt.Errorf("%s: %w", s.name, err)
		}
		m.Log.Printf("setup: %s done in %s", s.name, time.Since(start).Round(time.Millisecond))
	}
	if m.rebuilt && m.ReapplyEnv != nil {
		m.ReapplyEnv()
	}
	return nil
}

func (m *Mounter) mount(source, target, fstype string, flags uintptr, data string) error {
	if err := syscall.Mount(source, target, fstype, flags, data); err != nil {
		if errors.Is(err, syscall.EBUSY) {
			return nil
		}
		return fmt.Errorf("mount %s on %s (%s): %w", source, target, fstype, err)
	}
	return nil
}

func (m *Mounter) mounted(target string) bool {
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) > 4 && f[4] == target {
			return true
		}
	}
	return false
}

func (m *Mounter) run(name string, args ...string) error {
	if out, err := m.Run(name, args...); err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

// baseMounts makes sure the pseudo file systems exist; libkrun's init already
// mounts most of them, so this only fills gaps.
func (m *Mounter) baseMounts() error {
	for _, d := range []struct{ src, target, fstype, data string }{
		{"proc", "/proc", "proc", ""},
		{"sysfs", "/sys", "sysfs", ""},
		{"devtmpfs", "/dev", "devtmpfs", ""},
		{"tmpfs", "/run", "tmpfs", "mode=0755"},
		{"tmpfs", "/tmp", "tmpfs", "mode=1777"},
	} {
		if m.mounted(d.target) {
			continue
		}
		if err := m.mount(d.src, d.target, d.fstype, syscall.MS_NOSUID|syscall.MS_NODEV, d.data); err != nil {
			return err
		}
	}
	return nil
}

// dataDisk mounts the per-space disk at /data, making a file system on a blank one, and grows the
// file system when the quota (the size of the disk image) was raised.
func (m *Mounter) dataDisk() error {
	dev := m.Opts.DataDevice
	for i := 0; i < 100; i++ { // the device node can lag the kernel by a moment
		if _, err := os.Stat(dev); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	f, err := os.Open(dev)
	if err != nil {
		return fmt.Errorf("the data disk %s is not there: %w. Check that the VM was started with a data disk", dev, err)
	}
	head := make([]byte, 128*1024)
	n, err := io.ReadFull(f, head)
	f.Close()
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return fmt.Errorf("read %s: %w", dev, err)
	}
	switch DecideDataDisk(head[:n]) {
	case DataDiskFormat:
		m.Log.Printf("setup: the data disk is blank; making an ext4 file system")
		// Sparse disk: do not write inode tables up front. -m 0: the quota is the disk's size.
		args := []string{"-q", "-b", "4096", "-L", "tp-data", "-m", "0", "-E", "lazy_itable_init=1,lazy_journal_init=1,nodiscard", dev}
		if blocks := deviceBlocks(dev); blocks > 0 {
			args = append(args, fmt.Sprint(FormatBlocks(blocks)))
		}
		if err := m.run("mkfs.ext4", args...); err != nil {
			return err
		}
	case DataDiskUnknown:
		return fmt.Errorf("the data disk %s holds something that is not an ext4 file system, so it was left alone. Restore it from a backup or remove disks/data.img to start with an empty disk", dev)
	}
	if err := os.MkdirAll(m.DataMount, 0o755); err != nil {
		return err
	}
	if err := m.mount(dev, m.DataMount, "ext4", syscall.MS_NOATIME, ""); err != nil {
		return err
	}
	// A larger disk image means a raised quota; growing is a no-op when nothing changed.
	if out, err := m.Run("resize2fs", dev); err != nil {
		m.Log.Printf("setup: resize2fs: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// deviceBlocks is the size of the block device in 4 KiB blocks, or 0 if it cannot be read.
func deviceBlocks(dev string) uint64 {
	b, err := os.ReadFile("/sys/class/block/" + filepath.Base(dev) + "/size")
	if err != nil {
		return 0
	}
	var sectors uint64
	if _, err := fmt.Sscanf(strings.TrimSpace(string(b)), "%d", &sectors); err != nil {
		return 0
	}
	return sectors * 512 / 4096
}

// dataFolders puts /home, /work and /opt on the data disk.
func (m *Mounter) dataFolders() error {
	d := m.DataMount
	for _, p := range []string{"home", "work", "opt", "system-upper"} {
		if err := os.MkdirAll(filepath.Join(d, p), 0o755); err != nil {
			return err
		}
	}
	if err := m.mount(filepath.Join(d, "home"), "/home", "", syscall.MS_BIND, ""); err != nil {
		return err
	}
	if err := m.mount(filepath.Join(d, "work"), "/work", "", syscall.MS_BIND, ""); err != nil {
		return err
	}
	// /work is shared by every member through the `space` group; the setgid bit keeps new files in it.
	if err := m.ensureGroup(spaceGroup); err != nil {
		return err
	}
	gid, err := lookupGID(spaceGroup)
	if err != nil {
		return err
	}
	if err := os.Chown("/work", 0, gid); err != nil {
		return err
	}
	// The mode is os's: a plain 0o2000 would be dropped, leaving /work without setgid. Some container hosts refuse
	// the setgid bit (EPERM, seen on Ubuntu 26.10); the default ACL and the watch keep /work shared without it.
	if err := os.Chmod("/work", 0o775|os.ModeSetgid); err != nil {
		m.Log.Printf("setup: could not give /work the setgid bit (%v); the watch keeps it shared instead", err)
		if err := os.Chmod("/work", 0o775); err != nil {
			return err
		}
	}
	// The default ACL makes what is made in /work group-writable whatever the maker's umask (guest-agent.md
	// section 4); the folders in it get it from the shared-files step, and new ones from the kernel.
	if _, err := ensureDefaultACL("/work", gid); err != nil {
		m.Log.Printf("setup: could not give /work its default ACL (%v); the watch keeps it shared instead", err)
	}
	// /opt keeps the base image's contents (pi) and adds what the space installs, so it is an
	// overlay whose upper layer is a plain folder on the data disk and survives image updates.
	return m.overlay("/opt", filepath.Join(d, "opt"), filepath.Join(d, ".opt-work"))
}

// gpuDevices lets every member use the GPU a space was given (docs/specs/space-runtime.md section 4).
// The VM has no udev, so the kernel's render nodes are root's alone (0600); they go to the `space`
// group that every member is in. card0 stays root's: the guest has no display (KMS is off).
// A VM without the GPU has no render node, and this does nothing.
func (m *Mounter) gpuDevices() error {
	nodes, err := filepath.Glob("/dev/dri/renderD*")
	if err != nil || len(nodes) == 0 {
		return err
	}
	gid, err := lookupGID(spaceGroup)
	if err != nil {
		return err
	}
	for _, n := range nodes {
		if err := os.Chown(n, 0, gid); err != nil {
			return err
		}
		if err := os.Chmod(n, 0o660); err != nil {
			return err
		}
	}
	return nil
}

func (m *Mounter) overlay(target, upper, work string) error {
	for _, p := range []string{upper, work} {
		if err := os.MkdirAll(p, 0o755); err != nil {
			return err
		}
	}
	opts := fmt.Sprintf("lowerdir=%s,upperdir=%s,workdir=%s", target, upper, work)
	if m.Opts.Container {
		// In a user namespace overlayfs can't use trusted.* xattrs (Linux 5.11 and later).
		opts += ",userxattr"
	}
	return m.mount("overlay", target, "overlay", 0, opts)
}

const baseVersionFile = ".base-image"

// systemLayer lays a writable layer over the base image's system folders. When the base image
// changed since the layer was made, the layer is emptied first and the space's packages are
// installed again from its environment file (base-image.md section 5).
func (m *Mounter) systemLayer() error {
	root := filepath.Join(m.DataMount, "system-upper")
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	marker := filepath.Join(root, baseVersionFile)
	prev, _ := os.ReadFile(marker)
	if string(prev) != m.Opts.ImageVersion {
		m.Log.Printf("setup: base image is %q, the system layer was made for %q; starting it again", m.Opts.ImageVersion, strings.TrimSpace(string(prev)))
		entries, _ := os.ReadDir(root)
		for _, e := range entries {
			if err := os.RemoveAll(filepath.Join(root, e.Name())); err != nil {
				return err
			}
		}
		if err := os.WriteFile(marker, []byte(m.Opts.ImageVersion), 0o644); err != nil {
			return err
		}
		m.rebuilt = len(prev) > 0 // a first boot has nothing to reinstall yet
	}
	for _, name := range Overlays {
		if err := m.overlay("/"+name, filepath.Join(root, name, "upper"), filepath.Join(root, name, "work")); err != nil {
			return err
		}
	}
	return nil
}

// spaceFolder mounts /space, the host's space folder shared with virtio-fs.
func (m *Mounter) spaceFolder() error {
	if err := os.MkdirAll(spaceMount, 0o755); err != nil {
		return err
	}
	// In a container /space is already a bind mount of the host folder.
	if !m.Opts.Container {
		if err := m.mount("space", spaceMount, "virtiofs", syscall.MS_NOSUID|syscall.MS_NODEV, ""); err != nil {
			return fmt.Errorf("%w. The VM must be started with a virtio-fs share tagged \"space\"", err)
		}
	}
	// Members write here through the `space` group, like /work. A failure only means members
	// cannot write: the host side of the folder keeps working, so it is logged, not fatal.
	gid, err := lookupGID(spaceGroup)
	if err == nil {
		err = os.Chown(spaceMount, 0, gid)
	}
	if err == nil {
		err = os.Chmod(spaceMount, 0o775|os.ModeSetgid)
	}
	if err != nil {
		m.Log.Printf("setup: could not give the space group write access to %s: %v", spaceMount, err)
	}
	return nil
}

// grantedFolders mounts the folders an admin shared at /mnt/<name>. /mnt is a fresh tmpfs because
// the base image is read-only.
func (m *Mounter) grantedFolders() error {
	if len(m.Opts.Shares) == 0 {
		return nil
	}
	if err := m.mount("tmpfs", "/mnt", "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV, "mode=0755,size=1m"); err != nil {
		return err
	}
	for _, s := range m.Opts.Shares {
		target := filepath.Join("/mnt", s.Name)
		if err := os.MkdirAll(target, 0o755); err != nil {
			return err
		}
		flags := uintptr(syscall.MS_NOSUID | syscall.MS_NODEV)
		if s.ReadOnly {
			flags |= syscall.MS_RDONLY
		}
		if err := m.mount(s.Name, target, "virtiofs", flags, ""); err != nil {
			return err
		}
	}
	return nil
}

func (m *Mounter) ensureGroup(name string) error {
	if _, err := lookupGID(name); err == nil {
		return nil
	}
	return m.run("addgroup", "-S", name)
}

func lookupGID(name string) (int, error) {
	b, err := os.ReadFile("/etc/group")
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Split(line, ":")
		if len(f) >= 3 && f[0] == name {
			var gid int
			if _, err := fmt.Sscanf(f[2], "%d", &gid); err == nil {
				return gid, nil
			}
		}
	}
	return 0, fmt.Errorf("group %q does not exist", name)
}

// serviceUsers creates `space-runner`, the user automations run as: no login shell, in the shared
// group, with a home no member can read (guest-agent.md section 4).
func (m *Mounter) serviceUsers() error {
	if b, _ := os.ReadFile("/etc/passwd"); strings.Contains(string(b), "\n"+runnerUser+":") {
		return nil
	}
	if err := m.run("adduser", "-S", "-D", "-h", "/home/"+runnerUser, "-s", "/sbin/nologin", "-G", spaceGroup, runnerUser); err != nil {
		return err
	}
	return os.Chmod("/home/"+runnerUser, 0o700)
}

// sharedFiles keeps /space and /work writable by every member and the space-runner, whoever made what is
// in them (guest-agent.md section 4). It runs in the background so the space doesn't wait for it.
func (m *Mounter) sharedFiles() error {
	gid, err := lookupGID(spaceGroup)
	if err != nil {
		return err
	}
	go WatchShared([]string{spaceMount, "/work"}, gid, SharedSkip, m.Log.Printf)
	return nil
}

// network brings up the card with a fixed address (gvproxy's default network, so no DHCP wait), the
// internal names and the egress rules.
func (m *Mounter) network() error {
	o := m.Opts
	if err := os.WriteFile("/etc/hostname", []byte(o.Hostname+"\n"), 0o644); err != nil {
		return err
	}
	_ = syscall.Sethostname([]byte(o.Hostname))
	if err := os.WriteFile("/etc/hosts", []byte(o.HostsFile()), 0o644); err != nil {
		return err
	}
	if err := os.WriteFile("/etc/resolv.conf", []byte(o.ResolvConf()), 0o644); err != nil {
		return err
	}
	if err := m.run("ip", "link", "set", "lo", "up"); err != nil {
		return err
	}
	if _, err := os.Stat("/sys/class/net/eth0"); err != nil {
		// A VM without a network card (the image build uses libkrun's own networking).
		m.Log.Printf("setup: no eth0; skipping the network")
		return nil
	}
	for _, args := range [][]string{
		{"link", "set", "eth0", "up"},
		{"addr", "add", o.GuestAddr.String(), "dev", "eth0"},
		{"route", "add", "default", "via", o.Gateway.String()},
	} {
		if err := m.run("ip", args...); err != nil {
			return err
		}
	}
	return m.loadRules()
}

func (m *Mounter) loadRules() error {
	if o := m.Opts; o.EgressPort == 0 {
		// TODO(egress proxy): the proxy is a separate piece of work. Until the host passes
		// TP_GUEST_EGRESS_PORT, members' web traffic (ports 80 and 443) is dropped.
		m.Log.Printf("setup: no egress proxy is configured; members' outbound web traffic is blocked")
	}
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(m.Opts.Ruleset())
	if out, err := children.CombinedOutput(cmd); err != nil {
		return fmt.Errorf("nft: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}
