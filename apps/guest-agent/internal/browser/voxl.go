package browser

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// The live view's encoder is voxl (browser.md section 3): a program that watches the display for
// damage, encodes only the parts that changed with x264, and sharpens regions that have gone still.
// The agent runs one per video run on the loopback interface, as the browser's user, and speaks its
// WebSocket protocol:
//
//	server -> agent  text    {"t":"hello","w":..,"h":..}, pings
//	server -> agent  binary  16 byte header, then one H.264 access unit in Annex B form
//	                         [0]=1  [1] bit0 keyframe, bit1 paint-over  [2:6] frame id
//	                         [6:10] capture to send time in tenths of a millisecond  [10:16] stripes
//	agent  -> server text    "v,1" (start), "a,<id>" (ack), "kf" (keyframe), "cap,<kbit/s>"
//
// Each frame goes on as one data chunk in the format the GStreamer path used: a flag byte (bit 0
// keyframe, bit 1 paint-over), the capture time in milliseconds since the epoch as a uint64, then
// the access unit. voxl sends nothing while the screen is still, and keyframes only when asked.

const (
	voxlHeader = 16
	// defaultKeyEvery is how often a keyframe is asked for while the picture changes, so the relay's group of
	// frames since the last keyframe stays short for a viewer that arrives later.
	defaultKeyEvery = 4 * time.Second
	// minKeyGap bounds keyframe requests: each one costs a large frame.
	minKeyGap = 250 * time.Millisecond
)

// useVoxl says whether the live view's encoder is voxl rather than GStreamer.
func (m *Manager) useVoxl() bool {
	if m.cfg.VoxlCmd != nil {
		return true
	}
	if m.cfg.Voxl == "" {
		return false
	}
	_, err := os.Stat(m.cfg.Voxl)
	return err == nil
}

func (m *Manager) voxlArgv(p VideoParams, port int) []string {
	if m.cfg.VoxlCmd != nil {
		return m.cfg.VoxlCmd(p, port)
	}
	// Read-only: this connection only watches, whatever it sends; input, the clipboard, files and
	// audio are the browser's own business (DevTools) and stay off. The ceiling is the highest
	// bitrate the stream is ever asked for, and the floor the lowest rung of the ladder; the relay
	// sets the actual rate with cap, because only it sees the viewers.
	return []string{
		m.cfg.Voxl,
		"--addr=127.0.0.1", "--port=" + strconv.Itoa(port),
		"--read-only", "--audio-enabled=false", "--enable-clipboard=false", "--file-transfers=none",
		"--framerate=" + strconv.Itoa(p.FPS),
		"--max-kbps=" + strconv.Itoa(maxBitrate), "--min-kbps=" + strconv.Itoa(minBitrate),
	}
}

const (
	minBitrate = 500
	maxBitrate = 6000
)

// voxlLive is the agent's end of one voxl run.
type voxlLive struct {
	ws *wsConn

	mu       sync.Mutex
	lastKey  time.Time
	sawFrame bool // a frame since the last keyframe request
	closed   bool
}

func (l *voxlLive) send(s string) {
	l.mu.Lock()
	closed := l.closed
	l.mu.Unlock()
	if !closed {
		_ = l.ws.WriteText(s)
	}
}

// keyframe asks for one unless another was asked for a moment ago. It reports whether it asked.
func (l *voxlLive) keyframe(now time.Time) bool {
	l.mu.Lock()
	if l.closed || now.Sub(l.lastKey) < minKeyGap {
		l.mu.Unlock()
		return false
	}
	l.lastKey = now
	l.sawFrame = false
	l.mu.Unlock()
	_ = l.ws.WriteText("kf")
	return true
}

func (l *voxlLive) setBitrate(kbps int) {
	l.send("cap," + strconv.Itoa(clamp(kbps, minBitrate, maxBitrate)))
}

func (l *voxlLive) close() {
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
	_ = l.ws.Close()
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// startVoxlLocked starts voxl for p and the goroutine that turns its frames into data chunks.
func (s *session) startVoxlLocked(p VideoParams) error {
	port, err := freeLoopbackPort()
	if err != nil {
		return protocol.Errf(protocol.CodeInternal, "could not start the video encoder: %v", err)
	}
	password := randomHex(16)
	env := append(s.m.env(),
		"VOXL_PASSWORD="+password,
		fmt.Sprintf("VOXL_CROP=%dx%d", p.Width, p.Height),
	)
	c, err := s.m.launch(spec{argv: s.m.voxlArgv(p, port), env: env})
	if err != nil {
		return protocol.Errf(protocol.CodeInternal, "could not start the video encoder: %v", err)
	}
	run := &videoRun{c: c, done: make(chan struct{})}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	ws, err := s.dialVoxl(c, addr, password)
	if err != nil {
		c.kill()
		<-c.done
		return protocol.Errf(protocol.CodeInternal, "could not reach the video encoder: %v", err)
	}
	live := &voxlLive{ws: ws}
	run.live = live
	s.video = run
	s.m.mu.Lock()
	sink := s.m.sink
	s.m.mu.Unlock()
	if sink != nil {
		_ = sink.SendEvent("browser.video", map[string]any{
			"stream": s.videoStream, "width": p.Width, "height": p.Height, "fps": p.FPS, "bitrate": p.Bitrate,
		})
	}
	live.setBitrate(p.Bitrate)
	live.send("v,1")
	go s.pumpVoxl(run, live, sink, p)
	return nil
}

// dialVoxl connects once voxl is listening: it needs a moment to open the display and bind.
func (s *session) dialVoxl(c *child, addr, password string) (*wsConn, error) {
	deadline := time.Now().Add(10 * time.Second)
	var last error
	for time.Now().Before(deadline) {
		ws, err := wsDial(addr, "/ws?token="+password, 2*time.Second)
		if err == nil {
			return ws, nil
		}
		last = err
		select {
		case <-c.done:
			return nil, fmt.Errorf("it ended before it was ready (%v)", last)
		case <-time.After(50 * time.Millisecond):
		}
	}
	return nil, last
}

// pumpVoxl forwards voxl's frames until the connection ends, acknowledging each at once: the agent
// is on the same machine, so its acks say nothing about the path to the viewer, which the relay
// judges from the viewers' own sockets.
func (s *session) pumpVoxl(run *videoRun, live *voxlLive, sink Sink, p VideoParams) {
	defer close(run.done)
	defer live.close()
	// While the picture changes, a keyframe every keyEvery.
	stopKeys := make(chan struct{})
	defer close(stopKeys)
	go func() {
		every := s.m.cfg.KeyEvery
		if every <= 0 {
			every = defaultKeyEvery
		}
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-stopKeys:
				return
			case now := <-t.C:
				live.mu.Lock()
				due := live.sawFrame
				live.mu.Unlock()
				if due {
					live.keyframe(now)
				}
			}
		}
	}()
	// voxl can send a frame or two ahead of the first keyframe on a new connection. The relay and the viewer
	// would drop them; there is no reason to carry them.
	sawKey := false
	for {
		op, msg, err := live.ws.Read()
		if err != nil {
			return
		}
		if op == wsText {
			var hello struct {
				T string `json:"t"`
				W int    `json:"w"`
				H int    `json:"h"`
			}
			if json.Unmarshal(msg, &hello) == nil && hello.T == "hello" && (hello.W != p.Width || hello.H != p.Height) {
				s.m.cfg.Log("browser: video encoder sizes the picture %dx%d, asked for %dx%d", hello.W, hello.H, p.Width, p.Height)
			}
			if hello.T == "close" {
				return
			}
			continue
		}
		if len(msg) <= voxlHeader || msg[0] != 1 {
			continue
		}
		live.send("a," + strconv.FormatUint(uint64(binary.BigEndian.Uint32(msg[2:6])), 10))
		// Only whole pictures: a striped frame would need the parts joined, and the agent never asks for stripes.
		if msg[11] > 1 {
			continue
		}
		flags := msg[1] & 3
		if flags&1 != 0 {
			sawKey = true
		}
		if !sawKey {
			continue
		}
		age := time.Duration(binary.BigEndian.Uint32(msg[6:10])) * 100 * time.Microsecond
		au := msg[voxlHeader:]
		payload := make([]byte, 9+len(au))
		payload[0] = flags
		binary.BigEndian.PutUint64(payload[1:], uint64(time.Now().Add(-age).UnixMilli()))
		copy(payload[9:], au)
		if len(payload) > protocol.MaxDataPayload {
			// A keyframe this large is not expected at this resolution; ask for a fresh one rather than break the link.
			live.keyframe(time.Now())
			continue
		}
		live.mu.Lock()
		if flags&1 != 0 {
			live.lastKey = time.Now()
			live.sawFrame = false
		} else {
			live.sawFrame = true
		}
		live.mu.Unlock()
		seq := s.vseq.Add(1)
		if sink != nil {
			_ = sink.SendData(s.videoStream, seq, payload)
		}
	}
}
