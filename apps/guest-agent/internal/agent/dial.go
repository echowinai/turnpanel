package agent

import (
	"errors"
	"io"
)

func (c Config) dial() (io.ReadWriteCloser, error) {
	switch c.Mode {
	case ModeHost, ModeContainer:
		return dialHost(c.Socket)
	case ModeVM:
		return dialVsock(c.VsockPort)
	}
	return nil, errors.New("no transport for mode " + string(c.Mode))
}
