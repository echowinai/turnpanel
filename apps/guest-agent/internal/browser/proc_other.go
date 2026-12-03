//go:build !unix

package browser

import "errors"

func start(cfg Config, s spec) (*child, error) {
	return nil, errors.New("the agent browser runs inside a Linux space VM; on this platform the Super Space drives Chromium from the server")
}

func (m *Manager) prepareProfile() error { return nil }

func (m *Manager) suppressPrompts() error { return nil }
