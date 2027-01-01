package fs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Transfers keeps the fs.pack and fs.unpack sessions that copy a folder between spaces
// (space-migration.md section 4). The tar moves in pieces of at most MaxChunk over ordinary
// requests; a session the host stops calling is dropped after IdleTTL.
type Transfers struct {
	Paths   PathMapper
	IdleTTL time.Duration
	// UserName and GroupName name a numeric owner when packing; nil uses the system's names.
	UserName, GroupName func(id int) string
	Unpack              UnpackOptions
	// Share, when set, gives a tree unpacked under /work or /space the shared group and modes, as
	// the agent does at boot (guest-agent.md section 4).
	Share func(real string, step func() error) error

	mu       sync.Mutex
	sessions map[string]*transfer
	writers  map[string]bool
}

type transfer struct {
	progress  atomic.Uint64
	cancelled atomic.Bool
	mu        sync.Mutex // one call at a time per session
	timer     *time.Timer
	// pack reads the tar the packing goroutine writes.
	pack *io.PipeReader
	// unpack feeds the extracting goroutine, which answers on done.
	unpack *io.PipeWriter
	done   chan unpackResult
}

type unpackResult struct {
	counts UnpackCounts
	err    error
}

var errDropped = errors.New("the transfer was cancelled")

func newID(prefix string) string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func (t *Transfers) add(prefix string, tr *transfer) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.sessions == nil {
		t.sessions = map[string]*transfer{}
	}
	id := newID(prefix)
	t.sessions[id] = tr
	if t.IdleTTL > 0 {
		tr.timer = time.AfterFunc(t.IdleTTL, func() { t.drop(id) })
	}
	return id
}

// take finds a session and holds it for one call, pushing its idle deadline back.
func (t *Transfers) take(id string) (*transfer, error) {
	t.mu.Lock()
	tr := t.sessions[id]
	t.mu.Unlock()
	if tr == nil {
		return nil, protocol.Errf(protocol.CodeNotFound, "there is no transfer %q. It finished, was cancelled or sat idle too long; start again.", id)
	}
	tr.mu.Lock()
	if tr.cancelled.Load() {
		tr.mu.Unlock()
		return nil, errDropped
	}
	if tr.timer != nil {
		tr.timer.Reset(t.IdleTTL)
	}
	return tr, nil
}

// Progress counts visited entries, including directory metadata and sharing after the last byte.
func (t *Transfers) Progress(id string) uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	if tr := t.sessions[id]; tr != nil {
		return tr.progress.Load()
	}
	return 0
}

func (tr *transfer) step() error {
	if tr.cancelled.Load() {
		return errDropped
	}
	tr.progress.Add(1)
	return nil
}

func (t *Transfers) drop(id string) bool {
	t.mu.Lock()
	tr := t.sessions[id]
	delete(t.sessions, id)
	t.mu.Unlock()
	if tr == nil {
		return false
	}
	tr.cancelled.Store(true)
	if tr.timer != nil {
		tr.timer.Stop()
	}
	// Closing the pipe ends the goroutine on the other side of it.
	if tr.pack != nil {
		tr.pack.CloseWithError(errDropped)
	}
	if tr.unpack != nil {
		tr.unpack.CloseWithError(errDropped)
	}
	return true
}

// Len is the number of open sessions.
func (t *Transfers) Len() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.sessions)
}

// StartPack checks root and starts packing it in the background.
func (t *Transfers) StartPack(vmRoot string, o PackOptions) (string, error) {
	real, err := t.Paths.Resolve(vmRoot)
	if err != nil {
		return "", err
	}
	if err := o.validate(); err != nil {
		return "", err
	}
	// A missing root is answered now rather than as the first piece.
	if info, err := os.Stat(real); err != nil {
		return "", mapErr(err)
	} else if !info.IsDir() {
		return "", protocol.Errf(protocol.CodeInvalidInput, "the root to pack is not a folder.")
	}
	pr, pw := io.Pipe()
	tr := &transfer{pack: pr}
	o.Step = tr.step
	go func() { pw.CloseWithError(Pack(real, o, pw, t.UserName, t.GroupName)) }()
	return t.add("pk-", tr), nil
}

// MeasurePack counts what packing root would carry.
func (t *Transfers) MeasurePack(vmRoot string, o PackOptions) (Measurement, error) {
	real, err := t.Paths.Resolve(vmRoot)
	if err != nil {
		return Measurement{}, err
	}
	return Measure(real, o)
}

// NextPiece answers the next piece of a pack, at most MaxChunk bytes. The session ends with the
// piece that has eof set.
func (t *Transfers) NextPiece(id string) ([]byte, bool, error) {
	tr, err := t.take(id)
	if err != nil {
		return nil, false, err
	}
	defer tr.mu.Unlock()
	if tr.pack == nil {
		return nil, false, protocol.Errf(protocol.CodeInvalidInput, "%q is an unpack, not a pack.", id)
	}
	buf := make([]byte, MaxChunk)
	n, err := io.ReadFull(tr.pack, buf)
	switch {
	case err == nil:
		return buf[:n], false, nil
	case errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF):
		t.drop(id)
		return buf[:n], true, nil
	default:
		t.drop(id)
		return nil, false, err
	}
}

// StartUnpack makes root if needed and starts a goroutine extracting what Feed sends.
func (t *Transfers) StartUnpack(vmRoot string) (string, error) {
	real, err := t.Paths.Resolve(vmRoot)
	if err != nil {
		return "", err
	}
	if w, ok := t.Paths.(WriteChecker); ok {
		if err := w.CheckWrite(vmRoot); err != nil {
			return "", err
		}
	}
	// Dropping the RPC closes the pipe immediately, but a filesystem syscall
	// may still be completing. Keep overlapping roots fenced until the worker exits.
	root, err := filepath.Abs(real)
	if err != nil {
		return "", err
	}
	t.mu.Lock()
	for active := range t.writers {
		if root == active || strings.HasPrefix(root, active+string(filepath.Separator)) || strings.HasPrefix(active, root+string(filepath.Separator)) {
			t.mu.Unlock()
			return "", protocol.Errf(protocol.CodeBusy, "an earlier unpack is still finishing")
		}
	}
	if t.writers == nil {
		t.writers = make(map[string]bool)
	}
	t.writers[root] = true
	t.mu.Unlock()
	shared := t.Share != nil && underShared(vmRoot)
	pr, pw := io.Pipe()
	tr := &transfer{unpack: pw, done: make(chan unpackResult, 1)}
	go func() {
		o := t.Unpack
		o.Step = tr.step
		counts, err := Unpack(real, pr, o)
		if err == nil && shared {
			err = t.Share(real, tr.step)
		}
		// Whatever follows the end of the archive is read and dropped, so a feed never blocks.
		if err == nil {
			_, _ = io.Copy(io.Discard, pr)
		}
		pr.CloseWithError(errOr(err, errors.New("the archive ended early")))
		t.mu.Lock()
		delete(t.writers, root)
		t.mu.Unlock()
		tr.done <- unpackResult{counts, err}
	}()
	return t.add("up-", tr), nil
}

func errOr(err, fallback error) error {
	if err != nil {
		return err
	}
	return fallback
}

// Feed hands the unpack its next piece. With eof it waits until everything is written and answers
// the counts. An extraction error comes back from the next call and ends the session.
func (t *Transfers) Feed(id string, data []byte, eof bool) (*UnpackCounts, error) {
	if len(data) > MaxChunk {
		return nil, protocol.Errf(protocol.CodeInvalidInput, "a piece is limited to %d bytes per call.", MaxChunk)
	}
	tr, err := t.take(id)
	if err != nil {
		return nil, err
	}
	defer tr.mu.Unlock()
	if tr.unpack == nil {
		return nil, protocol.Errf(protocol.CodeInvalidInput, "%q is a pack, not an unpack.", id)
	}
	if _, werr := tr.unpack.Write(data); werr != nil {
		t.drop(id)
		return nil, errOr((<-tr.done).err, werr)
	}
	if !eof {
		return nil, nil
	}
	_ = tr.unpack.Close()
	res := <-tr.done
	if !t.drop(id) && res.err == nil {
		return nil, errDropped
	}
	if res.err != nil {
		return nil, res.err
	}
	return &res.counts, nil
}

// Cancel drops a pack or unpack session.
func (t *Transfers) Cancel(id string) error {
	// Never queue cancellation behind a blocked pipe read or write.
	if !t.drop(id) {
		return protocol.Errf(protocol.CodeNotFound, "there is no transfer %q.", id)
	}
	return nil
}

// underShared says whether a VM path is /work, /space or below them.
func underShared(vmPath string) bool {
	clean := path.Clean(vmPath)
	for _, p := range []string{"/work", "/space"} {
		if clean == p || len(clean) > len(p) && clean[:len(p)+1] == p+"/" {
			return true
		}
	}
	return false
}
