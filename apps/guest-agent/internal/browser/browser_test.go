//go:build unix

package browser

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type chunk struct {
	stream uint32
	seq    uint64
	data   []byte
}

type fakeSink struct {
	mu     sync.Mutex
	chunks []chunk
	events []string
}

func (f *fakeSink) SendData(stream uint32, seq uint64, data []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.chunks = append(f.chunks, chunk{stream, seq, append([]byte(nil), data...)})
	return nil
}
func (f *fakeSink) SendEvent(event string, _ any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, event)
	return nil
}
func (f *fakeSink) on(stream uint32) []chunk {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []chunk
	for _, c := range f.chunks {
		if c.stream == stream {
			out = append(out, c)
		}
	}
	return out
}

func wait(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// fakeConfig stands in for Chromium with `cat`, which echoes DevTools requests (fd 3) back as replies
// (fd 4), and for the encoder with a file of frames.
func fakeConfig(t *testing.T, frames string) Config {
	dir := t.TempDir()
	return Config{
		ProfileDir: filepath.Join(dir, "profile"), Display: ":77", Width: 640, Height: 480,
		ChromiumCmd: func(string, string) []string { return []string{"/bin/sh", "-c", "exec cat <&3 >&4"} },
		XvfbCmd:     func() []string { return nil },
		VideoCmd: func(VideoParams) []string {
			return []string{"/bin/sh", "-c", "cat " + frames + "; sleep 30"}
		},
	}
}

func TestDevToolsMessagesRoundTripOverTheStream(t *testing.T) {
	m := NewManager(fakeConfig(t, os.DevNull))
	sink := &fakeSink{}
	started, err := m.Start(sink, "")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if started.CDPStream < firstStreamID {
		t.Errorf("browser streams must not collide with process streams: %d", started.CDPStream)
	}
	msg := []byte(`{"id":1,"method":"Browser.getVersion"}` + "\x00")
	m.Write(started.CDPStream, msg)
	wait(t, "the echoed reply", func() bool {
		var got []byte
		for _, c := range sink.on(started.CDPStream) {
			got = append(got, c.data...)
		}
		return bytes.Equal(got, msg)
	})
	// Writes to some other stream must not reach the browser.
	m.Write(5, []byte("nope\x00"))
	time.Sleep(50 * time.Millisecond)
	if n := len(sink.on(started.CDPStream)); n != 1 {
		t.Errorf("chunks %d, want 1", n)
	}
	// A second start while it runs answers with the same stream.
	again, err := m.Start(sink, "")
	if err != nil || again.CDPStream != started.CDPStream {
		t.Errorf("second start: %+v %v", again, err)
	}
}

func TestVideoSendsOneAccessUnitPerChunkWithTheKeyframeFlag(t *testing.T) {
	frames := filepath.Join(t.TempDir(), "frames.h264")
	stream := bytes.Join([][]byte{au(true, 1), au(false, 2), au(false, 3)}, nil)
	if err := os.WriteFile(frames, stream, 0o600); err != nil {
		t.Fatal(err)
	}
	m := NewManager(fakeConfig(t, frames))
	sink := &fakeSink{}
	started, err := m.Start(sink, "")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	vs, err := m.Video(VideoParams{On: true, Bitrate: 100000, FPS: 60})
	if err != nil || vs != started.CDPStream+1 {
		t.Fatalf("video stream %d %v", vs, err)
	}
	wait(t, "three frames", func() bool { return len(sink.on(vs)) == 3 })
	cs := sink.on(vs)
	for i, c := range cs {
		if c.seq != uint64(i+1) {
			t.Errorf("seq %d, want %d", c.seq, i+1)
		}
		if binary.BigEndian.Uint64(c.data[1:9]) == 0 {
			t.Error("capture time missing")
		}
	}
	if cs[0].data[0] != 1 || cs[1].data[0] != 0 {
		t.Errorf("keyframe flags %d %d", cs[0].data[0], cs[1].data[0])
	}
	if !bytes.Equal(cs[2].data[9:], au(false, 3)) {
		t.Error("the last frame must come out without a following frame to end it")
	}
	if _, err := m.Video(VideoParams{On: false}); err != nil {
		t.Fatal(err)
	}
}

func TestVideoParametersAreClamped(t *testing.T) {
	m := NewManager(fakeConfig(t, os.DevNull))
	var seen []VideoParams
	cfg := m.cfg
	cfg.VideoCmd = func(p VideoParams) []string {
		seen = append(seen, p)
		return []string{"/bin/sh", "-c", "sleep 30"}
	}
	m = NewManager(cfg)
	if _, err := m.Start(&fakeSink{}, ""); err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if _, err := m.Video(VideoParams{On: true, Bitrate: 99999, FPS: 5, Width: 9999, Height: 301}); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 {
		t.Fatalf("encoder starts: %d", len(seen))
	}
	p := seen[0]
	if p.Bitrate != 6000 || p.FPS != 15 {
		t.Errorf("bitrate %d fps %d, want 6000 and 15", p.Bitrate, p.FPS)
	}
	if p.Width != 640 || p.Height != 300 {
		t.Errorf("crop %dx%d: width is capped to the display and sizes made even", p.Width, p.Height)
	}
}

func TestKeyframeRequestsRestartTheEncoderAtMostOncePerSecond(t *testing.T) {
	cfg := fakeConfig(t, os.DevNull)
	starts := 0
	cfg.VideoCmd = func(VideoParams) []string {
		starts++
		return []string{"/bin/sh", "-c", "sleep 30"}
	}
	m := NewManager(cfg)
	if _, err := m.Start(&fakeSink{}, ""); err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if _, err := m.Video(VideoParams{On: true}); err != nil {
		t.Fatal(err)
	}
	for range 5 {
		if _, err := m.Video(VideoParams{On: true, Keyframe: true}); err != nil {
			t.Fatal(err)
		}
	}
	if starts != 1 {
		t.Errorf("encoder starts %d, want 1 (requests inside the first second are absorbed)", starts)
	}
}

func TestDetachStopsTheVideoButNotTheBrowser(t *testing.T) {
	m := NewManager(fakeConfig(t, os.DevNull))
	sink := &fakeSink{}
	if _, err := m.Start(sink, ""); err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if _, err := m.Video(VideoParams{On: true}); err != nil {
		t.Fatal(err)
	}
	m.Detach(sink)
	m.mu.Lock()
	s := m.sess
	m.mu.Unlock()
	s.vmu.Lock()
	running := s.video != nil
	s.vmu.Unlock()
	if running {
		t.Error("nobody is watching, so the encoder must stop")
	}
	select {
	case <-s.dead:
		t.Error("the browser must keep running")
	default:
	}
}

func TestStopEndsEverythingAndStartAgainWorks(t *testing.T) {
	m := NewManager(fakeConfig(t, os.DevNull))
	sink := &fakeSink{}
	first, err := m.Start(sink, "")
	if err != nil {
		t.Fatal(err)
	}
	m.Stop()
	second, err := m.Start(sink, "")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if second.CDPStream == first.CDPStream {
		t.Error("a new session needs new stream ids, so a late frame of the old one is not mistaken for the new")
	}
}

func TestStartExplainsAMissingBrowser(t *testing.T) {
	cfg := DefaultConfig()
	cfg.Chromium = "/nonexistent/chromium"
	cfg.User = ""
	m := NewManager(cfg)
	_, err := m.Start(&fakeSink{}, "")
	if err == nil {
		t.Fatal("expected an error")
	}
}

func TestStartWaitsForStopToReleaseTheSession(t *testing.T) {
	cfg := fakeConfig(t, os.DevNull)
	cfg.ChromiumCmd = func(string, string) []string {
		return []string{"/bin/sh", "-c", "trap 'sleep 0.2; exit 0' TERM; echo ready >&4; while :; do sleep 1; done"}
	}
	m := NewManager(cfg)
	sink := &fakeSink{}
	first, err := m.Start(sink, "")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	wait(t, "the browser's signal handler", func() bool { return len(sink.on(first.CDPStream)) > 0 })
	stopped := make(chan struct{})
	go func() { m.Stop(); close(stopped) }()
	wait(t, "stop to clear the old session", func() bool { m.mu.Lock(); defer m.mu.Unlock(); return m.sess == nil })
	second, err := m.Start(sink, "")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	default:
		t.Fatal("started before the old session and display stopped")
	}
	if first.CDPStream == second.CDPStream {
		t.Fatal("reused a stopped DevTools stream")
	}
}

func TestSuppressPromptsPreservesProfile(t *testing.T) {
	cfg := fakeConfig(t, "")
	m := NewManager(cfg)
	dir := filepath.Join(cfg.ProfileDir, "Default")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "Preferences")
	if err := os.WriteFile(path, []byte(`{"profile":{"name":"Garden","password_manager_enabled":true},"translate":{"enabled":true}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := m.suppressPrompts(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range [][]byte{[]byte(`"name":"Garden"`), []byte(`"credentials_enable_service":false`), []byte(`"password_manager_enabled":false`), []byte(`"notifications":2`), []byte(`"enabled":false`)} {
		if !bytes.Contains(data, want) {
			t.Fatalf("missing %s in %s", want, data)
		}
	}
}

// Stopping the encoder while it is still producing frames must not wait on the frame pump while
// holding the lock the pump needs; otherwise browser.stop never returns, holds the lifecycle lock,
// and every later browser.start hangs with the browser left running.
func TestStopWhileTheEncoderIsStreamingDoesNotHang(t *testing.T) {
	frames := filepath.Join(t.TempDir(), "frames.h264")
	stream := bytes.Join([][]byte{au(true, 1), au(false, 2), au(false, 3)}, nil)
	if err := os.WriteFile(frames, stream, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := fakeConfig(t, frames)
	cfg.VideoCmd = func(VideoParams) []string {
		return []string{"/bin/sh", "-c", "while :; do cat " + frames + "; done"}
	}
	m := NewManager(cfg)
	// A sink as slow as a busy link, so frames are still queued in the pump when the encoder stops.
	sink := &slowSink{}
	for i := range 5 {
		done := make(chan error, 1)
		go func() {
			if _, err := m.Start(sink, ""); err != nil {
				done <- err
				return
			}
			vs, err := m.Video(VideoParams{On: true})
			if err != nil {
				done <- err
				return
			}
			for len(sink.on(vs)) < 50 {
				time.Sleep(10 * time.Millisecond)
			}
			// A restart of the encoder takes the same path as a stop.
			if _, err := m.Video(VideoParams{On: true, Bitrate: 1000}); err != nil {
				done <- err
				return
			}
			m.Stop()
			done <- nil
		}()
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(15 * time.Second):
			t.Fatalf("round %d: stopping the streaming encoder hung", i)
		}
	}
}

type slowSink struct{ fakeSink }

func (f *slowSink) SendData(stream uint32, seq uint64, data []byte) error {
	time.Sleep(time.Millisecond)
	return f.fakeSink.SendData(stream, seq, data)
}
