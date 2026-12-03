package proc

// RingCapacity is the unacked output the agent keeps per process
// (guest-agent.md section 5).
const RingCapacity = 8 << 20

// Chunk is one piece of output with its sequence number. Sequence numbers
// start at 1 and count chunks, not bytes, so a chunk is acked as a unit.
type Chunk struct {
	Seq  uint64
	Data []byte
}

// Lost is a range of sequence numbers whose data was dropped unacked.
type Lost struct {
	From uint64 `json:"fromSeq"`
	To   uint64 `json:"toSeq"`
}

// Ring holds output the host has not acknowledged. When the host is away for
// long enough that the bytes exceed the capacity, the oldest chunks go first.
// Not safe for concurrent use; the process guards it.
type Ring struct {
	capacity int
	size     int
	chunks   []Chunk
	nextSeq  uint64
	// droppedThrough is the highest seq dropped for lack of space. Chunks
	// removed by an ack are not "dropped".
	droppedThrough uint64
}

func NewRing(capacity int) *Ring { return &Ring{capacity: capacity, nextSeq: 1} }

// Append stores a copy of data and returns its seq.
func (r *Ring) Append(data []byte) uint64 {
	seq := r.nextSeq
	r.nextSeq++
	r.chunks = append(r.chunks, Chunk{Seq: seq, Data: append([]byte(nil), data...)})
	r.size += len(data)
	// Always keep the newest chunk, even if it alone exceeds the capacity.
	for r.size > r.capacity && len(r.chunks) > 1 {
		old := r.chunks[0]
		r.size -= len(old.Data)
		r.droppedThrough = old.Seq
		r.chunks[0] = Chunk{}
		r.chunks = r.chunks[1:]
	}
	return seq
}

// Ack forgets every chunk with seq <= seq.
func (r *Ring) Ack(seq uint64) {
	i := 0
	for i < len(r.chunks) && r.chunks[i].Seq <= seq {
		r.size -= len(r.chunks[i].Data)
		r.chunks[i] = Chunk{}
		i++
	}
	r.chunks = r.chunks[i:]
	if len(r.chunks) == 0 {
		r.chunks = nil // let the backing array go
	}
}

// After returns the chunks with seq > after, and the range that was dropped
// after `after`, if any. A reattaching host calls this with its last acked seq.
func (r *Ring) After(after uint64) ([]Chunk, *Lost) {
	var lost *Lost
	if r.droppedThrough > after {
		lost = &Lost{From: after + 1, To: r.droppedThrough}
	}
	var out []Chunk
	for _, c := range r.chunks {
		if c.Seq > after {
			out = append(out, c)
		}
	}
	return out, lost
}

// LastSeq is the seq of the newest chunk ever appended (0 if none).
func (r *Ring) LastSeq() uint64 { return r.nextSeq - 1 }

// Len is the number of unacked bytes held.
func (r *Ring) Len() int { return r.size }
