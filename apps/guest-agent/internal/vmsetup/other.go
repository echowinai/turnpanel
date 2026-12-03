//go:build !linux

package vmsetup

import (
	"errors"
	"log"
)

// Mounter exists so the agent builds everywhere; VM setup only runs on Linux.
type Mounter struct {
	Opts       Options
	ReapplyEnv func()
}

func NewMounter(opts Options, _ *log.Logger) *Mounter { return &Mounter{Opts: opts} }

func (m *Mounter) MountAll() error {
	return errors.New("VM setup is only available on Linux")
}
