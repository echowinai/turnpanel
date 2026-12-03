package browser

import "bytes"

// An H.264 Annex B stream is NAL units, each behind a 00 00 01 (or 00 00 00 01) start code. The
// encoder is told to put an access unit delimiter (NAL type 9) at the front of every frame, so a
// frame is the delimiter, optional SPS/PPS/SEI, and one slice (the encoder is set to one slice per
// frame). The viewer's decoder wants whole frames, and the server needs to know which are
// keyframes, so the guest cuts the stream into frames here instead of passing pipe reads on.

const (
	nalSlice = 1
	nalIDR   = 5
	nalAUD   = 9
)

// Frame is one access unit.
type Frame struct {
	Data     []byte
	Keyframe bool
}

// Splitter cuts an Annex B byte stream into frames. Push returns the frames that are complete
// because a following delimiter arrived; Flush returns what is pending when no more bytes are
// coming soon (a frame is only known to be complete when the next one starts, which on a page
// that stopped changing would be never).
type Splitter struct {
	buf []byte
}

// Push adds bytes and returns the frames they completed.
func (s *Splitter) Push(p []byte) []Frame {
	s.buf = append(s.buf, p...)
	var out []Frame
	for {
		// Start of the second delimiter in the buffer ends the first frame.
		first := nextAUD(s.buf, 0)
		if first < 0 {
			// Nothing in the buffer begins a frame yet. Bytes before the first delimiter are
			// the tail of a frame we did not see the start of (the pipe opened mid-stream); drop
			// them when a delimiter finally shows up.
			if len(s.buf) > 1<<20 {
				s.buf = s.buf[:0]
			}
			return out
		}
		if first > 0 {
			s.buf = s.buf[first:]
		}
		second := nextAUD(s.buf, 3)
		if second < 0 {
			return out
		}
		out = append(out, makeFrame(s.buf[:second]))
		s.buf = append(s.buf[:0], s.buf[second:]...)
	}
}

// Flush returns the pending frame if it holds a slice, so it is complete enough to decode. The
// caller uses it after a short quiet period.
func (s *Splitter) Flush() []Frame {
	first := nextAUD(s.buf, 0)
	if first < 0 {
		return nil
	}
	pending := s.buf[first:]
	if !hasSlice(pending) {
		return nil
	}
	f := makeFrame(pending)
	s.buf = s.buf[:0]
	return []Frame{f}
}

func makeFrame(b []byte) Frame {
	data := append([]byte(nil), b...)
	return Frame{Data: data, Keyframe: hasNAL(data, nalIDR)}
}

// nextAUD finds the start code of the next access unit delimiter at or after from.
func nextAUD(b []byte, from int) int {
	for i := from; i+4 <= len(b); {
		j := bytes.Index(b[i:], []byte{0, 0, 1})
		if j < 0 {
			return -1
		}
		p := i + j
		// The NAL header byte follows the three-byte start code.
		if p+3 < len(b) && b[p+3]&0x1f == nalAUD {
			if p > 0 && b[p-1] == 0 {
				return p - 1
			}
			return p
		}
		i = p + 3
	}
	return -1
}

func hasNAL(b []byte, typ byte) bool {
	for i := 0; ; {
		j := bytes.Index(b[i:], []byte{0, 0, 1})
		if j < 0 {
			return false
		}
		p := i + j + 3
		if p >= len(b) {
			return false
		}
		if b[p]&0x1f == typ {
			return true
		}
		i = p
	}
}

func hasSlice(b []byte) bool { return hasNAL(b, nalSlice) || hasNAL(b, nalIDR) }
