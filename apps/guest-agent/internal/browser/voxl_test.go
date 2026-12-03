//go:build unix

package browser

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeVoxl is the server half of voxl's WebSocket protocol, on the port the agent will dial.
type fakeVoxl struct {
	ln       net.Listener
	mu       sync.Mutex
	conn     net.Conn
	path     string
	received []string
	ready    chan struct{}
}

func listenFakeVoxl(t *testing.T, port int) *fakeVoxl {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeVoxl{ln: ln, ready: make(chan struct{})}
	t.Cleanup(func() { _ = ln.Close() })
	go f.serve()
	return f
}

func (f *fakeVoxl) serve() {
	c, err := f.ln.Accept()
	if err != nil {
		return
	}
	r := bufio.NewReader(c)
	req, err := http.ReadRequest(r)
	if err != nil {
		return
	}
	sum := sha1.Sum([]byte(req.Header.Get("Sec-WebSocket-Key") + wsGUID))
	_, _ = c.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + base64.StdEncoding.EncodeToString(sum[:]) + "\r\n\r\n"))
	f.mu.Lock()
	f.conn, f.path = c, req.URL.String()
	f.mu.Unlock()
	close(f.ready)
	for {
		var h [2]byte
		if _, err := readFull(r, h[:]); err != nil {
			return
		}
		n := int(h[1] & 0x7f)
		if n == 126 {
			var b [2]byte
			_, _ = readFull(r, b[:])
			n = int(binary.BigEndian.Uint16(b[:]))
		}
		var mask [4]byte
		_, _ = readFull(r, mask[:])
		p := make([]byte, n)
		_, _ = readFull(r, p)
		for i := range p {
			p[i] ^= mask[i%4]
		}
		if h[0]&0x0f == wsText {
			f.mu.Lock()
			f.received = append(f.received, string(p))
			f.mu.Unlock()
		}
	}
}

func readFull(r *bufio.Reader, b []byte) (int, error) {
	n := 0
	for n < len(b) {
		m, err := r.Read(b[n:])
		n += m
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

func (f *fakeVoxl) got() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.received...)
}

func (f *fakeVoxl) count(prefix string) int {
	n := 0
	for _, m := range f.got() {
		if m == prefix || strings.HasPrefix(m, prefix+",") {
			n++
		}
	}
	return n
}

// send writes one unmasked server message.
func (f *fakeVoxl) send(op byte, p []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	h := []byte{0x80 | op}
	switch {
	case len(p) < 126:
		h = append(h, byte(len(p)))
	default:
		h = append(h, 126, byte(len(p)>>8), byte(len(p)))
	}
	_, _ = f.conn.Write(append(h, p...))
}

// frame builds a voxl frame message: a 16 byte header and the access unit.
func voxlFrame(id uint32, key, paintover bool, ageTenthsMs uint32, stripes byte, au []byte) []byte {
	h := make([]byte, voxlHeader)
	h[0] = 1
	if key {
		h[1] |= 1
	}
	if paintover {
		h[1] |= 2
	}
	binary.BigEndian.PutUint32(h[2:], id)
	binary.BigEndian.PutUint32(h[6:], ageTenthsMs)
	h[11] = stripes
	h[12] = stripes
	return append(h, au...)
}

type voxlHarness struct {
	m      *Manager
	sink   *fakeSink
	starts []VideoParams
	fakes  []*fakeVoxl
	stream uint32
}

func newVoxlHarness(t *testing.T) *voxlHarness {
	t.Helper()
	h := &voxlHarness{sink: &fakeSink{}}
	cfg := fakeConfig(t, os.DevNull)
	cfg.VoxlCmd = func(p VideoParams, port int) []string {
		h.starts = append(h.starts, p)
		h.fakes = append(h.fakes, listenFakeVoxl(t, port))
		return []string{"/bin/sh", "-c", "sleep 30"}
	}
	h.m = NewManager(cfg)
	if _, err := h.m.Start(h.sink, ""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.m.Stop)
	return h
}

func (h *voxlHarness) video(t *testing.T, p VideoParams) *fakeVoxl {
	t.Helper()
	stream, err := h.m.Video(p)
	if err != nil {
		t.Fatal(err)
	}
	h.stream = stream
	return h.fakes[len(h.fakes)-1]
}

func TestVoxlStartsReadOnlyWatchesAndSetsTheBitrate(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Bitrate: 1800, FPS: 30, Width: 640, Height: 400})
	wait(t, "the start messages", func() bool { return f.count("v") == 1 && f.count("cap") == 1 })
	if got := f.got(); got[0] != "cap,1800" || got[1] != "v,1" {
		t.Errorf("messages %v, want the bitrate and then the start", got)
	}
	if !strings.HasPrefix(f.path, "/ws?token=") || len(f.path) < len("/ws?token=")+16 {
		t.Errorf("the encoder must be reached with its password: %q", f.path)
	}
	if h.starts[0].Width != 640 || h.starts[0].Height != 400 {
		t.Errorf("crop %dx%d", h.starts[0].Width, h.starts[0].Height)
	}
	wait(t, "the size event", func() bool {
		h.sink.mu.Lock()
		defer h.sink.mu.Unlock()
		for _, e := range h.sink.events {
			if e == "browser.video" {
				return true
			}
		}
		return false
	})
}

func TestVoxlFramesBecomeChunksAndAreAcknowledged(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Width: 640, Height: 480})
	<-f.ready
	key := []byte{0, 0, 0, 1, 0x67, 1, 2, 3, 0, 0, 0, 1, 0x65, 9, 9}
	delta := []byte{0, 0, 0, 1, 0x41, 7}
	before := time.Now().UnixMilli()
	f.send(wsBinary, voxlFrame(10, true, false, 50, 1, key))   // 5 ms old
	f.send(wsBinary, voxlFrame(11, false, false, 0, 1, delta)) //
	f.send(wsBinary, voxlFrame(12, false, true, 0, 1, delta))  // paint-over
	wait(t, "three chunks", func() bool { return len(h.sink.on(h.stream)) == 3 })
	cs := h.sink.on(h.stream)
	for i, want := range []byte{1, 0, 2} {
		if cs[i].data[0] != want {
			t.Errorf("chunk %d flags %d, want %d", i, cs[i].data[0], want)
		}
	}
	if string(cs[0].data[9:]) != string(key) || string(cs[1].data[9:]) != string(delta) {
		t.Error("the access unit must pass through untouched")
	}
	at := int64(binary.BigEndian.Uint64(cs[0].data[1:]))
	if at < before-10 || at > time.Now().UnixMilli() {
		t.Errorf("capture time %d outside [%d, now]", at, before-10)
	}
	if cs[0].seq+1 != cs[1].seq || cs[1].seq+1 != cs[2].seq {
		t.Errorf("sequence numbers must count up by one: %d %d %d", cs[0].seq, cs[1].seq, cs[2].seq)
	}
	wait(t, "an ack for each frame", func() bool { return f.count("a") == 3 })
	acks := []string{}
	for _, m := range f.got() {
		if strings.HasPrefix(m, "a,") {
			acks = append(acks, m)
		}
	}
	if strings.Join(acks, " ") != "a,10 a,11 a,12" {
		t.Errorf("acks %v", acks)
	}
}

func TestVoxlFramesAheadOfTheFirstKeyframeAreNotSent(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Width: 640, Height: 480})
	<-f.ready
	delta := []byte{0, 0, 0, 1, 0x41, 7}
	f.send(wsBinary, voxlFrame(1, false, false, 0, 1, delta))
	f.send(wsBinary, voxlFrame(2, true, false, 0, 1, []byte{0, 0, 0, 1, 0x65}))
	f.send(wsBinary, voxlFrame(3, false, false, 0, 1, delta))
	wait(t, "the keyframe and the frame after it", func() bool { return len(h.sink.on(h.stream)) == 2 })
	cs := h.sink.on(h.stream)
	if cs[0].data[0]&1 == 0 {
		t.Error("the first frame sent must be a keyframe")
	}
	// Every frame is acknowledged all the same: the encoder's flow control counts them.
	wait(t, "three acks", func() bool { return f.count("a") == 3 })
}

func TestVoxlIgnoresStripedFramesAndPings(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Width: 640, Height: 480})
	<-f.ready
	f.send(wsPing, []byte("hi"))
	f.send(wsText, []byte(`{"t":"ping","s":1}`))
	f.send(wsBinary, voxlFrame(1, true, false, 0, 2, []byte{0, 0, 0, 1, 0x65})) // two stripes
	f.send(wsBinary, voxlFrame(2, true, false, 0, 1, []byte{0, 0, 0, 1, 0x65}))
	wait(t, "the whole frame", func() bool { return len(h.sink.on(h.stream)) == 1 })
	time.Sleep(50 * time.Millisecond)
	if n := len(h.sink.on(h.stream)); n != 1 {
		t.Errorf("chunks %d, want 1: a striped picture cannot be sent as one", n)
	}
}

func TestVoxlBitrateChangesAndKeyframesDoNotRestartIt(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Bitrate: 2500, FPS: 30, Width: 640, Height: 480})
	<-f.ready
	for _, br := range []int{1800, 1200, 800} {
		if _, err := h.m.Video(VideoParams{On: true, Bitrate: br, FPS: 30, Width: 640, Height: 480}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.m.Video(VideoParams{On: true, Keyframe: true, FPS: 30, Width: 640, Height: 480}); err != nil {
		t.Fatal(err)
	}
	if len(h.starts) != 1 {
		t.Fatalf("encoder starts %d, want 1: a bitrate step or a keyframe is a message, not a restart", len(h.starts))
	}
	wait(t, "the messages", func() bool { return f.count("cap") == 4 && f.count("kf") == 1 })
	var caps []string
	for _, m := range f.got() {
		if strings.HasPrefix(m, "cap,") {
			caps = append(caps, m)
		}
	}
	if strings.Join(caps, " ") != "cap,2500 cap,1800 cap,1200 cap,800" {
		t.Errorf("caps %v", caps)
	}
}

func TestVoxlKeyframeRequestsAreSpacedOut(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Width: 640, Height: 480})
	<-f.ready
	for range 8 {
		if _, err := h.m.Video(VideoParams{On: true, Keyframe: true, Width: 640, Height: 480}); err != nil {
			t.Fatal(err)
		}
	}
	wait(t, "the first request", func() bool { return f.count("kf") >= 1 })
	time.Sleep(50 * time.Millisecond)
	if n := f.count("kf"); n != 1 {
		t.Errorf("keyframe requests %d, want 1 inside %v", n, minKeyGap)
	}
}

func TestVoxlANewSizeOrFrameRateStartsItAgain(t *testing.T) {
	h := newVoxlHarness(t)
	h.video(t, VideoParams{On: true, FPS: 30, Width: 640, Height: 480})
	h.video(t, VideoParams{On: true, FPS: 30, Width: 640, Height: 300})
	h.video(t, VideoParams{On: true, FPS: 22, Width: 640, Height: 300})
	if len(h.starts) != 3 {
		t.Fatalf("encoder starts %d, want 3", len(h.starts))
	}
	if h.starts[1].Height != 300 || h.starts[2].FPS != 22 {
		t.Errorf("starts %+v", h.starts)
	}
}

func TestVoxlThatEndedIsStartedAgainOnTheNextRequest(t *testing.T) {
	h := newVoxlHarness(t)
	f := h.video(t, VideoParams{On: true, Width: 640, Height: 480})
	<-f.ready
	_ = f.conn.Close()
	h.m.mu.Lock()
	run := h.m.sess.video
	h.m.mu.Unlock()
	wait(t, "the pump to notice", func() bool { return closed(run.done) })
	h.video(t, VideoParams{On: true, Keyframe: true, Width: 640, Height: 480})
	if len(h.starts) != 2 {
		t.Errorf("encoder starts %d, want 2", len(h.starts))
	}
}

func TestVoxlAsksForAKeyframeEveryFewSecondsWhilePicturesChange(t *testing.T) {
	h := newVoxlHarness(t)
	h.m.cfg.KeyEvery = 80 * time.Millisecond
	f := h.video(t, VideoParams{On: true, Width: 640, Height: 480})
	<-f.ready
	f.send(wsBinary, voxlFrame(1, true, false, 0, 1, []byte{0, 0, 0, 1, 0x65}))
	time.Sleep(150 * time.Millisecond)
	if n := f.count("kf"); n != 0 {
		t.Fatalf("a keyframe was just made: %d requests", n)
	}
	f.send(wsBinary, voxlFrame(2, false, false, 0, 1, []byte{0, 0, 0, 1, 0x41}))
	wait(t, "the periodic keyframe", func() bool { return f.count("kf") == 1 })
	time.Sleep(250 * time.Millisecond)
	if n := f.count("kf"); n != 1 {
		t.Errorf("keyframes %d: a still screen must not be asked for more", n)
	}
}

func TestVoxlRunsWithItsOwnPasswordAndCropInItsEnvironment(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "env")
	cfg := fakeConfig(t, os.DevNull)
	var fake *fakeVoxl
	cfg.VoxlCmd = func(p VideoParams, port int) []string {
		fake = listenFakeVoxl(t, port)
		return []string{"/bin/sh", "-c", `echo "$VOXL_PASSWORD $VOXL_CROP" > ` + out + `; sleep 30`}
	}
	m := NewManager(cfg)
	if _, err := m.Start(&fakeSink{}, ""); err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if _, err := m.Video(VideoParams{On: true, Width: 640, Height: 400}); err != nil {
		t.Fatal(err)
	}
	<-fake.ready
	wait(t, "the environment", func() bool { b, _ := os.ReadFile(out); return len(b) > 0 })
	b, _ := os.ReadFile(out)
	f := strings.Fields(string(b))
	if len(f) != 2 || len(f[0]) < 32 || f[1] != "640x400" {
		t.Fatalf("environment %q", b)
	}
	if fake.path != "/ws?token="+f[0] {
		t.Errorf("the agent dialed %q, want the password the encoder was given", fake.path)
	}
}

func TestVoxlIsOnlyUsedWhenItIsInstalled(t *testing.T) {
	m := NewManager(Config{Voxl: "/nonexistent/voxl"})
	if m.useVoxl() {
		t.Error("a missing program must fall back to GStreamer")
	}
	exe, _ := os.Executable()
	if !NewManager(Config{Voxl: exe}).useVoxl() {
		t.Error("an installed program is used")
	}
	if NewManager(Config{}).useVoxl() {
		t.Error("no path means GStreamer")
	}
}

func TestVoxlFailingToStartIsReportedNotHung(t *testing.T) {
	cfg := fakeConfig(t, os.DevNull)
	cfg.VoxlCmd = func(VideoParams, int) []string { return []string{"/bin/sh", "-c", "exit 3"} }
	m := NewManager(cfg)
	if _, err := m.Start(&fakeSink{}, ""); err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	start := time.Now()
	_, err := m.Video(VideoParams{On: true, Width: 640, Height: 480})
	if err == nil || !strings.Contains(err.Error(), "video encoder") {
		t.Fatalf("error %v", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Errorf("took %v: an encoder that exited must be noticed at once, not after the connect deadline", time.Since(start))
	}
}
