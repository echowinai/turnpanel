package browser

import (
	"bytes"
	"os"
	"syscall"
)

// bindMount makes target show source, once. Reading the mount table first keeps a second
// browser.start (after the browser was stopped) from stacking another mount.
func bindMount(source, target string) error {
	if b, err := os.ReadFile("/proc/self/mountinfo"); err == nil {
		if bytes.Contains(b, []byte(" "+target+" ")) {
			return nil
		}
	}
	return syscall.Mount(source, target, "", syscall.MS_BIND, "")
}
