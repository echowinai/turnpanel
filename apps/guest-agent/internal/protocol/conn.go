package protocol

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"sync"
)

func sprintf(format string, args ...any) string { return fmt.Sprintf(format, args...) }

// Conn is one framed connection. Writes are serialised so frames from many
// goroutines never interleave; reads are meant for a single reader loop.
type Conn struct {
	rw  io.ReadWriteCloser
	br  *bufio.Reader
	wmu sync.Mutex

	closeOnce sync.Once
}

func NewConn(rw io.ReadWriteCloser) *Conn {
	return &Conn{rw: rw, br: bufio.NewReaderSize(rw, 64<<10)}
}

func (c *Conn) Read() (Frame, error) { return ReadFrame(c.br) }

// SendControl marshals v and sends it as a control frame.
func (c *Conn) SendControl(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	frame, err := EncodeControl(payload)
	if err != nil {
		return err
	}
	return c.write(frame)
}

// SendData sends one data chunk. Callers keep chunks within MaxDataPayload
// (the process pump reads in 32 KiB pieces), so one chunk is one frame and one seq.
func (c *Conn) SendData(stream uint32, seq uint64, data []byte) error {
	frame, err := EncodeData(stream, seq, data)
	if err != nil {
		return err
	}
	return c.write(frame)
}

func (c *Conn) SendEvent(event string, data any) error {
	return c.SendControl(Evt{T: "evt", Event: event, Data: data})
}

func (c *Conn) write(frame []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_, err := c.rw.Write(frame)
	return err
}

func (c *Conn) Close() error {
	var err error
	c.closeOnce.Do(func() { err = c.rw.Close() })
	return err
}
