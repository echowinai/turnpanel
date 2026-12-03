//go:build windows

package agent

import (
	"io"
	"net"
	"time"
)

// On Windows the host listens on a loopback port ("127.0.0.1:port"). A named pipe opened with os.OpenFile is a
// synchronous handle, where a read waiting for the host blocks every write the agent makes, so the two sides
// would wait on each other. A socket has no such limit, and the token authenticates the connection.
func dialHost(addr string) (io.ReadWriteCloser, error) {
	return net.DialTimeout("tcp", addr, 5*time.Second)
}
