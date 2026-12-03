// Package agent wires the feature packages to the connection: it dials the
// host, authenticates, and answers requests.
package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/browser"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/fs"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/vmsetup"
)

type Mode string

const (
	ModeVM   Mode = "vm"
	ModeHost Mode = "host"
	// ModeContainer is a VM's bring-up inside a container that turnpanel-sandbox made, talking to the host
	// over a Unix socket instead of vsock (docs/specs/space-runtime.md section 9).
	ModeContainer Mode = "container"
)

// ContainerSocket is where turnpanel-sandbox puts the host's socket inside a container.
const ContainerSocket = "/dev/tp-guest.sock"

type Config struct {
	Mode  Mode
	Token string
	// Socket is the Unix socket path (host and container modes; a loopback host:port on Windows).
	Socket string
	// Root holds space/, work/ and home/ in host mode.
	Root string
	// SpaceDir, when set, is the real folder behind /space in host mode.
	SpaceDir string
	// HostShares are the granted host folders in host mode (JSON in TP_GUEST_HOST_SHARES), standing in for the
	// virtio-fs mounts of a VM.
	HostShares   []fs.Share
	VsockPort    uint32
	ImageVersion string
	// GiveUpAfter makes the agent exit if it cannot reach the host for this
	// long (host mode, so a stopped server does not leave agents behind). Zero
	// means never.
	GiveUpAfter time.Duration
	// VM is the disks, folders and network the host asked for (VM and container modes).
	VM vmsetup.Options
	// Browser overrides where the agent browser's programs are (tests). Nil means the defaults in a
	// VM and no browser in host mode, where the server drives Chromium itself (browser.md section 1).
	Browser *browser.Config
}

// Env is the part of the process environment the agent reads, so a test can
// check the token is removed without touching the real one.
type Env interface {
	Get(key string) string
	Unset(key string)
}

const (
	EnvToken      = "TP_GUEST_TOKEN"
	EnvSocket     = "TP_GUEST_SOCKET"
	EnvRoot       = "TP_GUEST_ROOT"
	EnvSpaceDir   = "TP_GUEST_SPACE_DIR"
	EnvHostShares = "TP_GUEST_HOST_SHARES"
	EnvPort       = "TP_GUEST_PORT"
	EnvMode       = "TP_GUEST_MODE"
	EnvImage      = "TP_GUEST_IMAGE_VERSION"
	EnvGiveUp     = "TP_GUEST_GIVE_UP_SECONDS"
	defaultVsock  = 1024
)

// LoadConfig reads the configuration and removes the token from the
// environment straight away, so nothing the agent starts can inherit it.
// modeFlag, when not empty, overrides TP_GUEST_MODE.
func LoadConfig(env Env, modeFlag, defaultMode string) (Config, error) {
	cfg := Config{
		Token:        env.Get(EnvToken),
		Socket:       env.Get(EnvSocket),
		Root:         env.Get(EnvRoot),
		SpaceDir:     env.Get(EnvSpaceDir),
		ImageVersion: env.Get(EnvImage),
	}
	env.Unset(EnvToken)

	mode := modeFlag
	if mode == "" {
		mode = env.Get(EnvMode)
	}
	if mode == "" {
		mode = defaultMode
	}
	switch Mode(mode) {
	case ModeVM, ModeHost, ModeContainer:
		cfg.Mode = Mode(mode)
	default:
		return cfg, fmt.Errorf("unknown mode %q: use vm, container or host", mode)
	}
	if cfg.Token == "" {
		return cfg, errors.New(EnvToken + " is not set; the host passes the one-time token through the environment")
	}
	cfg.VsockPort = defaultVsock
	if p := env.Get(EnvPort); p != "" {
		n, err := strconv.ParseUint(p, 10, 32)
		if err != nil {
			return cfg, fmt.Errorf("%s=%q is not a port number", EnvPort, p)
		}
		cfg.VsockPort = uint32(n)
	}
	if cfg.Mode == ModeVM || cfg.Mode == ModeContainer {
		vm, err := vmsetup.ParseOptions(env.Get, cfg.ImageVersion)
		if err != nil {
			return cfg, err
		}
		vm.Container = cfg.Mode == ModeContainer
		cfg.VM = vm
	}
	if cfg.Mode == ModeContainer && cfg.Socket == "" {
		cfg.Socket = ContainerSocket
	}
	if cfg.Mode == ModeHost {
		if cfg.Socket == "" || cfg.Root == "" {
			return cfg, errors.New("host mode needs " + EnvSocket + " and " + EnvRoot)
		}
		if raw := env.Get(EnvHostShares); raw != "" {
			if err := json.Unmarshal([]byte(raw), &cfg.HostShares); err != nil {
				return cfg, fmt.Errorf("%s isn't valid JSON: %w", EnvHostShares, err)
			}
		}
		cfg.GiveUpAfter = 5 * time.Minute
		if s := env.Get(EnvGiveUp); s != "" {
			n, err := strconv.Atoi(s)
			if err != nil || n < 0 {
				return cfg, fmt.Errorf("%s=%q is not a number of seconds", EnvGiveUp, s)
			}
			cfg.GiveUpAfter = time.Duration(n) * time.Second
		}
	}
	return cfg, nil
}
