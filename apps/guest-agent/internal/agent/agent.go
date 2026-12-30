package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	osuser "os/user"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/browser"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/freeze"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/fs"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/ports"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/proc"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/system"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/vmsetup"
)

type Agent struct {
	packageLock sync.Mutex
	cfg         Config
	log         *log.Logger
	users       users.Backend
	paths       fs.PathMapper
	files       *fs.Service
	secrets     *fs.Secrets
	// transfers are the fs.pack and fs.unpack sessions of a space migration.
	transfers *fs.Transfers
	// rootFiles are fs.exists, fs.move and fs.remove, root's file operations for a restore.
	rootFiles *fs.RootFiles
	procs     *proc.Manager
	sampler   *system.Sampler
	ports     ports.Lister
	mounter   system.Mounter
	// browser is nil where the agent offers no browser (host mode).
	browser *browser.Manager
	// freezer holds /data still for a backup (fs.freeze); nil outside a VM, where the file system is the host's.
	freezer *freeze.Freezer

	// poweroff runs after a planned shutdown has stopped everything. In a VM it
	// powers the machine off; in host mode Run just returns.
	poweroff func()
	stop     context.CancelFunc

	// timing knobs, shortened by tests
	metricsEvery time.Duration
	portsEvery   time.Duration
}

func New(cfg Config, logger *log.Logger) (*Agent, error) {
	a := &Agent{cfg: cfg, log: logger, metricsEvery: 5 * time.Second, portsEvery: 2 * time.Second}
	switch cfg.Mode {
	case ModeHost:
		for _, d := range []string{"work", "home"} {
			if err := os.MkdirAll(filepath.Join(cfg.Root, d), 0o755); err != nil {
				return nil, err
			}
		}
		spaceDir := cfg.SpaceDir
		if spaceDir == "" {
			spaceDir = filepath.Join(cfg.Root, "space")
		}
		if err := os.MkdirAll(spaceDir, 0o755); err != nil {
			return nil, err
		}
		a.users = &users.Host{HomeRoot: filepath.Join(cfg.Root, "home")}
		a.paths = &fs.HostMapper{Root: cfg.Root, SpaceDir: cfg.SpaceDir, Shares: cfg.HostShares}
		a.mounter = system.NoopMounter{}
		a.sampler = &system.Sampler{DiskPath: cfg.Root}
	default:
		a.users = users.NewVM()
		a.paths = fs.Direct{}
		vm := vmsetup.NewMounter(cfg.VM, logger)
		if cfg.Mode == ModeVM {
			vm.ReapplyEnv = func() { go a.reapplyEnvironment() }
		}
		a.mounter = vm
		a.sampler = &system.Sampler{DiskPath: "/data"}
		if cfg.Mode == ModeContainer {
			a.sampler.Cgroup = "/sys/fs/cgroup"
		}
		if cfg.Mode == ModeVM {
			a.freezer = freeze.New(freeze.System{})
			a.poweroff = func() {
				if err := system.PowerOff(); err != nil {
					logger.Printf("power off: %v", err)
				}
			}
		}
		// In a container the agent is PID 1: when it returns, the container ends with it.
	}
	switch {
	case cfg.Browser != nil:
		bc := *cfg.Browser
		bc.Log = logger.Printf
		a.browser = browser.NewManager(bc)
	case cfg.Mode == ModeVM:
		bc := browser.DefaultConfig()
		bc.Log = logger.Printf
		a.browser = browser.NewManager(bc)
	}
	a.ports = ports.Default()
	a.files = &fs.Service{Paths: a.paths, Users: a.users}
	a.secrets = &fs.Secrets{Service: a.files, IdleTTL: 10 * time.Minute}
	a.transfers = &fs.Transfers{Paths: a.paths, IdleTTL: 10 * time.Minute}
	a.rootFiles = &fs.RootFiles{Paths: a.paths}
	if cfg.Mode != ModeHost {
		// A folder fs.move makes belongs to whoever owns the folder it is made in.
		a.rootFiles.Chown = os.Lchown
		// On the host every file belongs to the service account; in a VM or container unpacked files
		// go to the member named in the archive, and what is under /work and /space is shared.
		a.transfers.Unpack = fs.UnpackOptions{Chown: os.Lchown, LookupUser: lookupLinuxUser}
		a.transfers.Share = a.shareUnpacked
	}

	var reaper *proc.Reaper
	if os.Getpid() == 1 {
		// Orphans re-parent to PID 1; without reaping they pile up as zombies.
		reaper = proc.StartReaper()
	}
	a.procs = proc.NewManager(proc.Config{
		Users: a.users, Paths: a.paths, Reaper: reaper,
		ProcessStarted: a.secrets.ProcessStarted,
		ProcessEnded:   a.secrets.ProcessEnded,
	})
	a.ports = ports.JobLister{Lister: a.ports, Jobs: a.jobPids, Parent: ports.ParentPID}
	return a, nil
}

// jobPids maps the running processes the agent started for a job to that job.
func (a *Agent) jobPids() map[int]string {
	out := map[int]string{}
	for _, p := range a.procs.List() {
		if p.JobID != "" && !p.Exited && p.PID > 0 {
			out[p.PID] = p.JobID
		}
	}
	return out
}

func lookupLinuxUser(name string) (int, int, bool) {
	u, err := osuser.Lookup(name)
	if err != nil {
		return 0, 0, false
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	return uid, gid, err1 == nil && err2 == nil
}

// shareUnpacked gives an unpacked tree the shared group and modes, as the agent does at boot. The
// files are in place either way, so a failure is logged rather than failing the copy.
func (a *Agent) shareUnpacked(real string, step func() error) error {
	g, err := osuser.LookupGroup(users.SharedGroup)
	if err == nil {
		gid, _ := strconv.Atoi(g.Gid)
		_, err = vmsetup.ShareFolderProgress(real, gid, vmsetup.SharedSkip, step)
	}
	if err != nil {
		a.log.Printf("fs.unpack: sharing %s: %v", real, err)
	}
	return nil
}

// Run connects to the host and serves it until ctx ends or a planned shutdown
// completes. Losing the connection is normal (the server restarts); the agent
// keeps its processes and dials again.
func (a *Agent) Run(ctx context.Context) error {
	ctx, a.stop = context.WithCancel(ctx)
	defer a.stop()
	// Whatever ends the agent, do not leave members' processes or secret files
	// behind.
	defer func() {
		if a.browser != nil {
			a.browser.Stop()
		}
		a.procs.Terminate(2 * time.Second)
		a.secrets.RemoveAll()
	}()
	if err := a.mounter.MountAll(); err != nil {
		return fmt.Errorf("mount: %w", err)
	}
	backoff := 100 * time.Millisecond
	lastContact := time.Now()
	for ctx.Err() == nil {
		conn, err := a.connect()
		if err != nil {
			a.log.Printf("connect: %v", err)
			if a.cfg.GiveUpAfter > 0 && time.Since(lastContact) > a.cfg.GiveUpAfter {
				a.log.Printf("the host has been unreachable for %s; stopping", a.cfg.GiveUpAfter)
				return errors.New("host unreachable")
			}
			select {
			case <-ctx.Done():
			case <-time.After(backoff):
			}
			if backoff < 3*time.Second {
				backoff *= 2
			}
			continue
		}
		backoff = 100 * time.Millisecond
		a.serve(ctx, conn)
		lastContact = time.Now()
	}
	return nil
}

// authReplyTimeout is how long the host has to answer the auth frame.
const authReplyTimeout = 5 * time.Second

// connect dials and authenticates. The host answers res id 0 with ok, or closes.
func (a *Agent) connect() (*protocol.Conn, error) {
	rw, err := a.cfg.dial()
	if err != nil {
		return nil, err
	}
	conn := protocol.NewConn(rw)
	if err := conn.SendControl(protocol.Auth{T: "auth", Token: a.cfg.Token, Protocol: protocol.Version}); err != nil {
		conn.Close()
		return nil, err
	}
	// libkrun accepts the guest's connection before it has reached the host: if the server is gone
	// the answer never comes. A deadline turns that into an error, and the loop dials again.
	type deadliner interface{ SetReadDeadline(time.Time) error }
	d, hasDeadline := rw.(deadliner)
	if hasDeadline {
		_ = d.SetReadDeadline(time.Now().Add(authReplyTimeout))
	}
	f, err := conn.Read()
	if hasDeadline {
		_ = d.SetReadDeadline(time.Time{})
	}
	if err != nil {
		conn.Close()
		if errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, errors.New("the host did not answer the authentication in time")
		}
		if errors.Is(err, io.EOF) {
			return nil, errors.New("the host closed the connection without accepting it")
		}
		return nil, err
	}
	if f.Type != protocol.TypeControl {
		conn.Close()
		return nil, errors.New("unexpected frame in reply to auth")
	}
	var res protocol.Res
	if err := jsonUnmarshal(f.Control, &res); err != nil || res.T != "res" || res.ID != 0 || res.Error != nil {
		conn.Close()
		return nil, errors.New("the host rejected the authentication")
	}
	return conn, nil
}
