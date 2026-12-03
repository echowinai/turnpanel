// Package protocol is the wire format between tp-guest and the host
// (docs/specs/guest-agent.md section 2): length-prefixed frames, either a JSON
// control frame or a binary data frame.
package protocol

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

const (
	// Version is the protocol version the agent speaks. The host refuses a
	// guest whose version it does not support.
	Version = 1

	// MaxFrame bounds the bytes after the 4-byte length prefix. A hostile or
	// confused peer must not be able to make us allocate more than this.
	MaxFrame = 1 << 20

	TypeControl byte = 0x01
	TypeData    byte = 0x02

	// dataHeaderLen is the stream id (4) plus the sequence number (8).
	dataHeaderLen = 12

	// MaxDataPayload is the largest data payload that fits in one frame;
	// writers split anything bigger.
	MaxDataPayload = MaxFrame - 1 - dataHeaderLen
)

var (
	ErrFrameSize = errors.New("protocol: frame length out of range")
	ErrBadFrame  = errors.New("protocol: malformed frame")
)

// Frame is one decoded frame. For TypeControl only Control is set; for
// TypeData Stream, Seq and Data are set.
type Frame struct {
	Type    byte
	Control []byte
	Stream  uint32
	Seq     uint64
	Data    []byte
}

// ReadFrame reads exactly one frame. It returns io.EOF only when the peer
// closed cleanly between frames; a close in the middle is io.ErrUnexpectedEOF.
func ReadFrame(r io.Reader) (Frame, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return Frame{}, err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n < 1 || n > MaxFrame {
		return Frame{}, fmt.Errorf("%w: %d", ErrFrameSize, n)
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return Frame{}, err
	}
	switch body[0] {
	case TypeControl:
		return Frame{Type: TypeControl, Control: body[1:]}, nil
	case TypeData:
		if len(body) < 1+dataHeaderLen {
			return Frame{}, fmt.Errorf("%w: data frame shorter than its header", ErrBadFrame)
		}
		return Frame{
			Type:   TypeData,
			Stream: binary.BigEndian.Uint32(body[1:5]),
			Seq:    binary.BigEndian.Uint64(body[5:13]),
			Data:   body[13:],
		}, nil
	default:
		return Frame{}, fmt.Errorf("%w: unknown type 0x%02x", ErrBadFrame, body[0])
	}
}

// EncodeControl returns the full frame (length prefix included) for a JSON
// control payload.
func EncodeControl(json []byte) ([]byte, error) {
	if 1+len(json) > MaxFrame {
		return nil, fmt.Errorf("%w: control frame of %d bytes", ErrFrameSize, len(json))
	}
	out := make([]byte, 4+1+len(json))
	binary.BigEndian.PutUint32(out, uint32(1+len(json)))
	out[4] = TypeControl
	copy(out[5:], json)
	return out, nil
}

// EncodeData returns the full frame for one data chunk. Callers split chunks
// larger than MaxDataPayload.
func EncodeData(stream uint32, seq uint64, data []byte) ([]byte, error) {
	if len(data) > MaxDataPayload {
		return nil, fmt.Errorf("%w: data chunk of %d bytes", ErrFrameSize, len(data))
	}
	n := 1 + dataHeaderLen + len(data)
	out := make([]byte, 4+n)
	binary.BigEndian.PutUint32(out, uint32(n))
	out[4] = TypeData
	binary.BigEndian.PutUint32(out[5:], stream)
	binary.BigEndian.PutUint64(out[9:], seq)
	copy(out[17:], data)
	return out, nil
}
