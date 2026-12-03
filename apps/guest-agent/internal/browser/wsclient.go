package browser

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"time"
)

// A minimal WebSocket client (RFC 6455), enough to talk to the video encoder on the loopback
// interface: one handshake, whole text and binary messages in, masked text messages out. The agent
// takes no dependencies, and the encoder is the only server it ever speaks to.

const (
	wsText   = 1
	wsBinary = 2
	wsClose  = 8
	wsPing   = 9
	wsPong   = 10

	// wsMaxMessage bounds one message. A frame of the stream is tens of kilobytes; this only stops
	// a broken peer from making the agent allocate without limit.
	wsMaxMessage = 8 << 20
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

type wsConn struct {
	c  net.Conn
	r  *bufio.Reader
	mu sync.Mutex // serializes writes
}

// wsDial opens a WebSocket to ws://addr/path.
func wsDial(addr, path string, timeout time.Duration) (*wsConn, error) {
	c, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return nil, err
	}
	_ = c.SetDeadline(time.Now().Add(timeout))
	var nonce [16]byte
	_, _ = rand.Read(nonce[:])
	key := base64.StdEncoding.EncodeToString(nonce[:])
	req := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"+
		"Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n", path, addr, key)
	if _, err := io.WriteString(c, req); err != nil {
		_ = c.Close()
		return nil, err
	}
	r := bufio.NewReader(c)
	resp, err := http.ReadResponse(r, nil)
	if err != nil {
		_ = c.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = c.Close()
		return nil, fmt.Errorf("websocket upgrade refused: %s", resp.Status)
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	if resp.Header.Get("Sec-WebSocket-Accept") != base64.StdEncoding.EncodeToString(sum[:]) {
		_ = c.Close()
		return nil, errors.New("websocket upgrade answered with the wrong accept key")
	}
	_ = c.SetDeadline(time.Time{})
	return &wsConn{c: c, r: r}, nil
}

func (w *wsConn) Close() error { return w.c.Close() }

// Read returns the next whole text or binary message. Pings are answered and fragments joined.
func (w *wsConn) Read() (op byte, msg []byte, err error) {
	var buf []byte
	var first byte
	for {
		var h [2]byte
		if _, err = io.ReadFull(w.r, h[:]); err != nil {
			return 0, nil, err
		}
		fin := h[0]&0x80 != 0
		opcode := h[0] & 0x0f
		masked := h[1]&0x80 != 0
		n := uint64(h[1] & 0x7f)
		switch n {
		case 126:
			var b [2]byte
			if _, err = io.ReadFull(w.r, b[:]); err != nil {
				return 0, nil, err
			}
			n = uint64(binary.BigEndian.Uint16(b[:]))
		case 127:
			var b [8]byte
			if _, err = io.ReadFull(w.r, b[:]); err != nil {
				return 0, nil, err
			}
			n = binary.BigEndian.Uint64(b[:])
		}
		if n > wsMaxMessage || uint64(len(buf))+n > wsMaxMessage {
			return 0, nil, errors.New("websocket message too large")
		}
		var mask [4]byte
		if masked {
			if _, err = io.ReadFull(w.r, mask[:]); err != nil {
				return 0, nil, err
			}
		}
		payload := make([]byte, n)
		if _, err = io.ReadFull(w.r, payload); err != nil {
			return 0, nil, err
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i%4]
			}
		}
		switch opcode {
		case wsPing:
			_ = w.write(wsPong, payload)
			continue
		case wsPong:
			continue
		case wsClose:
			_ = w.write(wsClose, nil)
			return 0, nil, io.EOF
		case wsText, wsBinary:
			first = opcode
			buf = payload
		case 0: // continuation
			buf = append(buf, payload...)
		default:
			return 0, nil, fmt.Errorf("websocket opcode %d", opcode)
		}
		if fin {
			return first, buf, nil
		}
	}
}

// WriteText sends one text message.
func (w *wsConn) WriteText(s string) error { return w.write(wsText, []byte(s)) }

// write sends one final frame. Clients must mask what they send.
func (w *wsConn) write(op byte, payload []byte) error {
	var head [14]byte
	head[0] = 0x80 | op
	n := 2
	switch l := len(payload); {
	case l < 126:
		head[1] = 0x80 | byte(l)
	case l <= 0xffff:
		head[1] = 0x80 | 126
		binary.BigEndian.PutUint16(head[2:], uint16(l))
		n = 4
	default:
		head[1] = 0x80 | 127
		binary.BigEndian.PutUint64(head[2:], uint64(l))
		n = 10
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	copy(head[n:], mask[:])
	n += 4
	out := make([]byte, n+len(payload))
	copy(out, head[:n])
	for i, b := range payload {
		out[n+i] = b ^ mask[i%4]
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, err := w.c.Write(out)
	return err
}

// freeLoopbackPort asks the kernel for a port nothing is listening on. It can be taken again before
// the encoder binds it; the caller then sees the encoder fail to start and says so.
func freeLoopbackPort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}
