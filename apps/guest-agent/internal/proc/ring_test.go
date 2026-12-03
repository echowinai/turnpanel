package proc

import (
	"bytes"
	"testing"
)

func seqs(cs []Chunk) []uint64 {
	var out []uint64
	for _, c := range cs {
		out = append(out, c.Seq)
	}
	return out
}

func TestAppendAssignsIncreasingSeqAndCopiesData(t *testing.T) {
	r := NewRing(100)
	buf := []byte("abc")
	if r.Append(buf) != 1 || r.Append([]byte("d")) != 2 {
		t.Fatal("seq should start at 1 and increase")
	}
	buf[0] = 'X'
	got, _ := r.After(0)
	if !bytes.Equal(got[0].Data, []byte("abc")) {
		t.Fatalf("ring must not alias the caller's buffer: %q", got[0].Data)
	}
}

func TestAckForgetsAndAfterReplaysTheRest(t *testing.T) {
	r := NewRing(100)
	for i := 0; i < 5; i++ {
		r.Append([]byte("xx"))
	}
	r.Ack(2)
	if r.Len() != 6 {
		t.Fatalf("size after ack: %d", r.Len())
	}
	got, lost := r.After(3)
	if lost != nil || len(got) != 2 || got[0].Seq != 4 {
		t.Fatalf("after(3): %v lost=%v", seqs(got), lost)
	}
	r.Ack(99)
	if got, _ := r.After(0); len(got) != 0 || r.Len() != 0 {
		t.Fatal("ack beyond the end should empty the ring")
	}
	if r.Append([]byte("z")) != 6 {
		t.Fatal("seq must keep counting after the ring empties")
	}
}

func TestOverflowDropsOldestAndReportsTheLostRange(t *testing.T) {
	r := NewRing(10)
	for i := 0; i < 6; i++ {
		r.Append([]byte("1234")) // 4 bytes each; 2 fit
	}
	got, lost := r.After(0)
	if len(got) != 2 || got[0].Seq != 5 || got[1].Seq != 6 {
		t.Fatalf("kept %v", seqs(got))
	}
	if lost == nil || lost.From != 1 || lost.To != 4 {
		t.Fatalf("lost = %+v", lost)
	}
	// A host that already has seq 3 only lost 4.
	if _, lost := r.After(3); lost == nil || lost.From != 4 || lost.To != 4 {
		t.Fatalf("lost after 3 = %+v", lost)
	}
	// A host that acked everything dropped is not told anything is lost.
	if _, lost := r.After(4); lost != nil {
		t.Fatalf("nothing lost after 4, got %+v", lost)
	}
}

func TestNewestChunkIsKeptEvenIfLargerThanCapacity(t *testing.T) {
	r := NewRing(2)
	r.Append([]byte("abcdef"))
	if got, _ := r.After(0); len(got) != 1 {
		t.Fatalf("got %d chunks", len(got))
	}
}

func TestAckedChunksAreNotReportedLost(t *testing.T) {
	r := NewRing(8)
	r.Append([]byte("1234"))
	r.Append([]byte("1234"))
	r.Ack(2)
	r.Append([]byte("1234"))
	r.Append([]byte("1234"))
	r.Append([]byte("1234")) // drops seq 3
	if _, lost := r.After(2); lost == nil || lost.From != 3 || lost.To != 3 {
		t.Fatalf("lost = %+v", lost)
	}
}
