//go:build linux

package agent

import (
	"fmt"
	"io"
	"os"
	"syscall"
	"time"
	"unsafe"
)

const (
	afVsock       = 40
	vmaddrCIDHost = 2
)

// sockaddrVM is struct sockaddr_vm from <linux/vm_sockets.h>.
type sockaddrVM struct {
	family    uint16
	reserved1 uint16
	port      uint32
	cid       uint32
	zero      [4]byte
}

// dialVsock connects to the host (CID 2). It uses raw syscalls because the
// standard library has no vsock support and the agent avoids dependencies; the
// connected fd is wrapped as an *os.File, which is enough for a byte stream.
func dialVsock(port uint32) (io.ReadWriteCloser, error) {
	fd, err := syscall.Socket(afVsock, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("vsock socket: %w", err)
	}
	// Non-blocking from the start: when the host side is not listening (the server is restarting)
	// libkrun does not refuse the connection, it just never answers, and a blocking connect would
	// hang the agent for good. A short wait, then dial again, finds the new server.
	if err := syscall.SetNonblock(fd, true); err != nil {
		syscall.Close(fd)
		return nil, err
	}
	sa := sockaddrVM{family: afVsock, port: port, cid: vmaddrCIDHost}
	for {
		_, _, e := syscall.Syscall(syscall.SYS_CONNECT, uintptr(fd), uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa))
		if e == syscall.EINTR {
			continue
		}
		if e == syscall.EINPROGRESS {
			if err := waitWritable(fd, dialTimeout); err != nil {
				syscall.Close(fd)
				return nil, fmt.Errorf("vsock connect to host port %d: %w", port, err)
			}
			if soerr, err := syscall.GetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_ERROR); err != nil || soerr != 0 {
				syscall.Close(fd)
				if err == nil {
					err = syscall.Errno(soerr)
				}
				return nil, fmt.Errorf("vsock connect to host port %d: %w", port, err)
			}
		} else if e != 0 {
			syscall.Close(fd)
			return nil, fmt.Errorf("vsock connect to host port %d: %w", port, e)
		}
		break
	}
	return os.NewFile(uintptr(fd), "vsock"), nil
}

const dialTimeout = 3 * time.Second

// waitWritable waits until a connecting socket is ready or the time is up.
func waitWritable(fd int, d time.Duration) error {
	var set syscall.FdSet
	set.Bits[fd/64] |= 1 << (uint(fd) % 64)
	tv := syscall.NsecToTimeval(d.Nanoseconds())
	for {
		n, err := syscall.Select(fd+1, nil, &set, nil, &tv)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("no answer from the host within %s", d)
		}
		return nil
	}
}
