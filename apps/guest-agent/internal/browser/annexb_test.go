package browser

import (
	"bytes"
	"testing"
)

var sc4 = []byte{0, 0, 0, 1}

func nal(typ byte, body ...byte) []byte {
	return append(append([]byte(nil), sc4...), append([]byte{typ}, body...)...)
}

func au(key bool, body byte) []byte {
	var b []byte
	b = append(b, nal(0x09, 0xf0)...) // delimiter
	if key {
		b = append(b, nal(0x67, 1, 2, 3)...) // SPS
		b = append(b, nal(0x68, 4)...)       // PPS
		b = append(b, nal(0x65, body, body)...)
	} else {
		b = append(b, nal(0x41, body, body)...)
	}
	return b
}

func TestSplitterCutsFramesAtDelimitersAndFlagsKeyframes(t *testing.T) {
	var s Splitter
	stream := bytes.Join([][]byte{au(true, 7), au(false, 8), au(false, 9)}, nil)
	// Feed it in awkward pieces: frames must not depend on how the pipe splits reads.
	var got []Frame
	for i := 0; i < len(stream); i += 5 {
		got = append(got, s.Push(stream[i:min(i+5, len(stream))])...)
	}
	if len(got) != 2 {
		t.Fatalf("complete frames before the last delimiter arrives: %d, want 2", len(got))
	}
	if !got[0].Keyframe || got[1].Keyframe {
		t.Errorf("keyframe flags: %v %v", got[0].Keyframe, got[1].Keyframe)
	}
	if !bytes.Equal(got[0].Data, au(true, 7)) || !bytes.Equal(got[1].Data, au(false, 8)) {
		t.Error("frame bytes differ from what was written")
	}
	last := s.Flush()
	if len(last) != 1 || !bytes.Equal(last[0].Data, au(false, 9)) {
		t.Fatalf("flush should return the pending frame, got %v", last)
	}
	if s.Flush() != nil {
		t.Error("a flushed frame must not come out twice")
	}
}

func TestSplitterDropsTheTailOfAFrameItNeverSawTheStartOf(t *testing.T) {
	var s Splitter
	got := s.Push(append([]byte{9, 9, 9, 9}, au(false, 1)...))
	got = append(got, s.Push(au(false, 2))...)
	if len(got) != 1 || !bytes.Equal(got[0].Data, au(false, 1)) {
		t.Fatalf("got %v", got)
	}
}

func TestFlushWaitsForASlice(t *testing.T) {
	var s Splitter
	s.Push(nal(0x09, 0xf0))
	if s.Flush() != nil {
		t.Error("a delimiter alone is not a decodable frame")
	}
}
