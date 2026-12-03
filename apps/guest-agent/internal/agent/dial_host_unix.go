//go:build unix

package agent

import (
	"io"
	"net"
	"time"
)

func dialHost(path string) (io.ReadWriteCloser, error) {
	return net.DialTimeout("unix", path, 5*time.Second)
}
