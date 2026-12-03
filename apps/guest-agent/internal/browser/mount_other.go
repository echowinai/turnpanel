//go:build unix && !linux

package browser

import "os"

// Off Linux (host mode on a developer's machine) the profile just lives where it is told to.
func bindMount(source, target string) error {
	_ = os.MkdirAll(target, 0o700)
	return nil
}
