//go:build unix

package browser

import (
	"encoding/binary"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"
)

// Runs the real thing: Xvfb, Chromium on it and voxl. It needs the programs, so it runs only when
// TURNPANEL_TEST_VOXL names the voxl binary (and TURNPANEL_TEST_CHROMIUM the browser).
//
//	TURNPANEL_TEST_VOXL=/path/voxl TURNPANEL_TEST_CHROMIUM=/usr/bin/chromium go test -run Real ./internal/browser
//
// TURNPANEL_TEST_DUMP=<dir> also writes each frame as <dir>/<n>.h264, for decoding elsewhere.

const animationPage = `<body style="margin:0"><div id=a style="width:100vw;height:100vh"></div><script>
let i=0;(function f(){a.style.background='hsl('+(i++*7%360)+',80%,50%)';requestAnimationFrame(f)})()</script></body>`

type collector struct {
	mu     sync.Mutex
	frames []chunk
	last   time.Time
}

func (c *collector) SendData(stream uint32, seq uint64, data []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.frames = append(c.frames, chunk{stream, seq, append([]byte(nil), data...)})
	c.last = time.Now()
	return nil
}
func (c *collector) SendEvent(string, any) error { return nil }
func (c *collector) take() []chunk {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.frames
	c.frames = nil
	return out
}

func nalTypes(au []byte) []int {
	var out []int
	for i := 0; i+3 < len(au); i++ {
		if au[i] == 0 && au[i+1] == 0 && au[i+2] == 1 {
			out = append(out, int(au[i+3]&0x1f))
			i += 2
		}
	}
	return out
}

func has(xs []int, v int) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}

func kbps(cs []chunk, d time.Duration) float64 {
	n := 0
	for _, c := range cs {
		n += len(c.data) - 9
	}
	return float64(n) * 8 / 1000 / d.Seconds()
}

func TestRealVoxlStreamsAChromiumOnXvfb(t *testing.T) {
	voxl, chromium := os.Getenv("TURNPANEL_TEST_VOXL"), os.Getenv("TURNPANEL_TEST_CHROMIUM")
	if voxl == "" || chromium == "" {
		t.Skip("set TURNPANEL_TEST_VOXL and TURNPANEL_TEST_CHROMIUM to run against the real programs")
	}
	display := ":" + strconv.Itoa(60+os.Getpid()%30)
	dir := t.TempDir()
	cfg := Config{
		Chromium: chromium, Xvfb: "Xvfb", Voxl: voxl, Display: display, Width: 1280, Height: 1024,
		ProfileDir: dir + "/profile", Log: t.Logf,
		ChromiumCmd: func(profile, _ string) []string {
			return []string{chromium, "--user-data-dir=" + profile, "--remote-debugging-pipe", "--no-first-run",
				"--no-sandbox", "--disable-gpu", "--kiosk", "--window-position=0,0", "--window-size=1280,1024",
				"data:text/html," + url.PathEscape(animationPage)}
		},
		KeyEvery: 2 * time.Second,
	}
	m := NewManager(cfg)
	sink := &collector{}
	if _, err := m.Start(sink, ""); err != nil {
		t.Fatal(err)
	}
	defer m.Stop()
	if !m.useVoxl() {
		t.Fatal("voxl must be the encoder here")
	}
	time.Sleep(2 * time.Second) // Chromium paints its first page

	if _, err := m.Video(VideoParams{On: true, Bitrate: 2500, FPS: 30, Width: 1280, Height: 800}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	_ = sink.take() // let the rate settle
	time.Sleep(3 * time.Second)
	hi := sink.take()
	if len(hi) < 60 {
		t.Fatalf("a changing page gave %d frames in 3 s at 30 fps, want at least 60", len(hi))
	}
	var keys int
	for i, c := range hi {
		if len(c.data) > 9 && c.data[0]&1 != 0 {
			keys++
			types := nalTypes(c.data[9:])
			if !has(types, 7) || !has(types, 8) || !has(types, 5) {
				t.Errorf("frame %d is flagged a keyframe but has NAL types %v, want SPS, PPS and IDR", i, types)
			}
		}
		if i > 0 && c.seq != hi[i-1].seq+1 {
			t.Errorf("sequence jumps from %d to %d", hi[i-1].seq, c.seq)
		}
		at := int64(binary.BigEndian.Uint64(c.data[1:]))
		if d := time.Now().UnixMilli() - at; d < 0 || d > 6000 {
			t.Errorf("capture time is %d ms old", d)
		}
	}
	if keys < 1 {
		t.Error("no keyframe in three seconds with a keyframe due every two")
	}
	rate := kbps(hi, 3*time.Second)
	t.Logf("2500 kbit/s cap: %d frames, %.0f kbit/s, %d keyframes", len(hi), rate, keys)
	if rate > 2500*1.4 {
		t.Errorf("%.0f kbit/s against a 2500 kbit/s cap", rate)
	}
	if dump := os.Getenv("TURNPANEL_TEST_DUMP"); dump != "" {
		for i, c := range hi {
			_ = os.WriteFile(fmt.Sprintf("%s/%04d-%d.h264", dump, i, c.data[0]), c.data[9:], 0o644)
		}
	}

	// A lower rate is a message, not a restart: frames keep coming with no gap in the sequence.
	lastSeq := hi[len(hi)-1].seq
	if _, err := m.Video(VideoParams{On: true, Bitrate: 600, FPS: 30, Width: 1280, Height: 800}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	_ = sink.take()
	time.Sleep(3 * time.Second)
	lo := sink.take()
	if len(lo) < 30 {
		t.Fatalf("only %d frames at the low rate", len(lo))
	}
	if lo[0].seq <= lastSeq {
		t.Errorf("sequence went backwards across the rate change")
	}
	rate = kbps(lo, 3*time.Second)
	t.Logf("600 kbit/s cap: %d frames, %.0f kbit/s", len(lo), rate)
	if rate > 600*1.6 {
		t.Errorf("%.0f kbit/s against a 600 kbit/s cap", rate)
	}

	// A keyframe on request comes quickly.
	_ = sink.take()
	asked := time.Now()
	if _, err := m.Video(VideoParams{On: true, Bitrate: 600, FPS: 30, Width: 1280, Height: 800, Keyframe: true}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		for _, c := range sink.take() {
			if c.data[0]&1 != 0 {
				t.Logf("keyframe %v after asking", time.Since(asked).Round(time.Millisecond))
				return
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Error("no keyframe within 2 s of asking for one")
}
