package protocol

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"testing"
	"testing/iotest"
)

func TestControlFrameRoundTrip(t *testing.T) {
	frame, err := EncodeControl([]byte(`{"t":"ack","stream":1,"seq":2}`))
	if err != nil {
		t.Fatal(err)
	}
	if binary.BigEndian.Uint32(frame) != uint32(len(frame)-4) || frame[4] != TypeControl {
		t.Fatalf("bad header: % x", frame[:6])
	}
	got, err := ReadFrame(bytes.NewReader(frame))
	if err != nil {
		t.Fatal(err)
	}
	if got.Type != TypeControl || string(got.Control) != `{"t":"ack","stream":1,"seq":2}` {
		t.Fatalf("unexpected frame: %+v", got)
	}
}

func TestDataFrameRoundTrip(t *testing.T) {
	frame, err := EncodeData(7, 1<<40+5, []byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := ReadFrame(bytes.NewReader(frame))
	if err != nil {
		t.Fatal(err)
	}
	if got.Type != TypeData || got.Stream != 7 || got.Seq != 1<<40+5 || string(got.Data) != "hello" {
		t.Fatalf("unexpected frame: %+v", got)
	}
}

func TestReadsFramesDeliveredOneByteAtATime(t *testing.T) {
	a, _ := EncodeControl([]byte(`{"t":"evt"}`))
	b, _ := EncodeData(1, 1, []byte("xyz"))
	r := iotest.OneByteReader(bytes.NewReader(append(a, b...)))
	f1, err := ReadFrame(r)
	if err != nil || f1.Type != TypeControl {
		t.Fatalf("first: %+v %v", f1, err)
	}
	f2, err := ReadFrame(r)
	if err != nil || string(f2.Data) != "xyz" {
		t.Fatalf("second: %+v %v", f2, err)
	}
	if _, err := ReadFrame(r); !errors.Is(err, io.EOF) {
		t.Fatalf("want EOF between frames, got %v", err)
	}
}

func TestTruncatedFrameIsUnexpectedEOF(t *testing.T) {
	frame, _ := EncodeData(1, 1, []byte("abcdef"))
	_, err := ReadFrame(bytes.NewReader(frame[:len(frame)-2]))
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("got %v", err)
	}
}

func TestRejectsOversizeAndEmptyLengthsBeforeAllocating(t *testing.T) {
	for _, n := range []uint32{0, MaxFrame + 1, 1 << 31} {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], n)
		if _, err := ReadFrame(bytes.NewReader(hdr[:])); !errors.Is(err, ErrFrameSize) {
			t.Errorf("length %d: got %v", n, err)
		}
	}
}

func TestRejectsUnknownTypeAndShortDataHeader(t *testing.T) {
	if _, err := ReadFrame(bytes.NewReader([]byte{0, 0, 0, 2, 0x09, 0})); !errors.Is(err, ErrBadFrame) {
		t.Errorf("unknown type: %v", err)
	}
	short := append([]byte{0, 0, 0, 5, TypeData}, 1, 2, 3, 4)
	if _, err := ReadFrame(bytes.NewReader(short)); !errors.Is(err, ErrBadFrame) {
		t.Errorf("short data header: %v", err)
	}
}

func TestMaxSizedFramesFitAndLargerOnesAreRefused(t *testing.T) {
	if _, err := EncodeData(1, 1, make([]byte, MaxDataPayload)); err != nil {
		t.Fatalf("largest data chunk should fit: %v", err)
	}
	if _, err := EncodeData(1, 1, make([]byte, MaxDataPayload+1)); !errors.Is(err, ErrFrameSize) {
		t.Fatalf("got %v", err)
	}
	if _, err := EncodeControl(make([]byte, MaxFrame)); !errors.Is(err, ErrFrameSize) {
		t.Fatalf("got %v", err)
	}
}

func TestKind(t *testing.T) {
	k, err := Kind([]byte(`{"t":"auth","token":"x","protocol":1}`))
	if err != nil || k != "auth" {
		t.Fatalf("%q %v", k, err)
	}
}
