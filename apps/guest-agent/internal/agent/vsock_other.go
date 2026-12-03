//go:build !linux

package agent

import (
	"errors"
	"io"
)

func dialVsock(uint32) (io.ReadWriteCloser, error) {
	return nil, errors.New("vsock needs Linux; use host mode on this operating system")
}
