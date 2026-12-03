//go:build linux

package sandbox

import (
	"fmt"
	"net"
	"os"
	"syscall"
	"unsafe"
)

const (
	tunSetIff     = 0x400454ca
	iffTap        = 0x0002
	iffNoPi       = 0x1000
	siocSifHwAddr = 0x8924
	arphrdEther   = 1
)

// makeTap makes the container's network card, eth0, in the current network namespace, with the VM's MAC
// address, and returns its file descriptor. Frames read from it are the container's; frames written to it
// reach the container.
func makeTap(mac net.HardwareAddr) (int, error) {
	fd, err := syscall.Open("/dev/net/tun", syscall.O_RDWR|syscall.O_CLOEXEC, 0)
	if err != nil {
		return -1, fmt.Errorf("open /dev/net/tun: %w", err)
	}
	var ifr [40]byte
	copy(ifr[:], "eth0")
	*(*uint16)(unsafe.Pointer(&ifr[16])) = iffTap | iffNoPi
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), tunSetIff, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		syscall.Close(fd)
		return -1, fmt.Errorf("make the tap card: %w", e)
	}
	s, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		syscall.Close(fd)
		return -1, err
	}
	defer syscall.Close(s)
	var hw [40]byte
	copy(hw[:], "eth0")
	*(*uint16)(unsafe.Pointer(&hw[16])) = arphrdEther
	copy(hw[18:], mac)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(s), siocSifHwAddr, uintptr(unsafe.Pointer(&hw))); e != 0 {
		syscall.Close(fd)
		return -1, fmt.Errorf("set the tap card's address: %w", e)
	}
	return fd, nil
}

// sendFd passes a file descriptor over a Unix socket.
func sendFd(sock *os.File, fd int) error {
	return syscall.Sendmsg(int(sock.Fd()), []byte{0}, syscall.UnixRights(fd), nil, 0)
}

// recvFd takes one passed over a Unix socket.
func recvFd(sock *os.File) (int, error) {
	buf := make([]byte, 1)
	oob := make([]byte, syscall.CmsgSpace(4))
	_, oobn, _, _, err := syscall.Recvmsg(int(sock.Fd()), buf, oob, 0)
	if err != nil {
		return -1, err
	}
	msgs, err := syscall.ParseSocketControlMessage(oob[:oobn])
	if err != nil || len(msgs) == 0 {
		return -1, fmt.Errorf("the container sent no network card (%v)", err)
	}
	fds, err := syscall.ParseUnixRights(&msgs[0])
	if err != nil || len(fds) == 0 {
		return -1, fmt.Errorf("the container sent no network card (%v)", err)
	}
	return fds[0], nil
}

// vfkitMagic is what gvproxy's vfkit socket expects first from a client.
var vfkitMagic = []byte("VFKT")

// pump carries frames between the tap card and gvproxy's vfkit socket until either side ends, so the
// container has the same network as a VM (vm-networking.md).
func pump(tapFd int, gvproxy, local string, logf func(string, ...any)) error {
	if err := syscall.SetNonblock(tapFd, true); err != nil {
		return err
	}
	tap := os.NewFile(uintptr(tapFd), "tap")
	_ = os.Remove(local)
	conn, err := net.DialUnix("unixgram", &net.UnixAddr{Name: local, Net: "unixgram"}, &net.UnixAddr{Name: gvproxy, Net: "unixgram"})
	if err != nil {
		return fmt.Errorf("connect to gvproxy at %s: %w", gvproxy, err)
	}
	if _, err := conn.Write(vfkitMagic); err != nil {
		return fmt.Errorf("greet gvproxy: %w", err)
	}
	go func() {
		buf := make([]byte, 65536)
		for {
			n, err := tap.Read(buf)
			if err != nil {
				logf("network: reading the card: %v", err)
				return
			}
			if _, err := conn.Write(buf[:n]); err != nil {
				logf("network: sending to gvproxy: %v", err)
			}
		}
	}()
	go func() {
		buf := make([]byte, 65536)
		for {
			n, err := conn.Read(buf)
			if err != nil {
				logf("network: reading from gvproxy: %v", err)
				return
			}
			if _, err := tap.Write(buf[:n]); err != nil {
				logf("network: writing to the card: %v", err)
			}
		}
	}()
	return nil
}
