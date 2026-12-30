// Package browser runs the space's one Chromium session inside the VM (docs/specs/browser.md): a
// browser on a virtual display, run as the tp-browser user with its profile on the data disk. The
// DevTools protocol reaches the host over one guest-agent stream, and while someone watches the
// display is encoded to H.264 and sent over another.
package browser

import (
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Stream ids for the browser are allocated from here up. The process manager counts up from 1, so
// the two never meet.
const firstStreamID uint32 = 0x80000000

// chunkSize is how much of the DevTools pipe goes into one data frame.
const chunkSize = 32 << 10

// quiet is how long the video reader waits for more bytes before it treats the pending frame as
// complete. The encoder writes a frame in one go, so a pause means the frame has ended.
const quiet = 4 * time.Millisecond

// Sink is the connection the browser's data and events go to.
type Sink interface {
	SendData(stream uint32, seq uint64, data []byte) error
	SendEvent(event string, data any) error
}

// Config says where the programs are and who the browser runs as. The zero value is not useful;
// use DefaultConfig for a VM.
type Config struct {
	Chromium string
	Xvfb     string
	Gst      string
	// Voxl is the live view's encoder (browser.md section 3). When the file exists it is used; otherwise
	// the agent falls back to GStreamer. Empty means GStreamer only.
	Voxl string
	// User the browser, the display and the encoder run as. Empty runs them as the agent's own user
	// (tests, host mode).
	User string
	// ProfileDir is Chromium's user data directory. PersistDir, when set, is where it really lives
	// on the data disk and is bind-mounted onto ProfileDir, so an image update (which empties the
	// system layer) keeps the sign-ins.
	ProfileDir string
	PersistDir string
	Display    string
	// CAFile is the space's egress CA certificate (PEM), which the host writes into the space folder. When it
	// exists it is imported into the browser user's NSS database, because Chromium on Linux trusts NSS and
	// not the system bundle (vm-networking.md section 4). Empty turns this off.
	CAFile string
	// Certutil is NSS's certificate tool (`nss-tools`); a missing one skips the import with a log line.
	Certutil string
	Width    int
	Height   int
	Log      func(format string, args ...any)
	// KeyEvery is how often the encoder is asked for a keyframe while the picture changes; 0 is four seconds.
	KeyEvery time.Duration

	// Overrides for tests. Each returns the full command line.
	ChromiumCmd func(profile, proxy string) []string
	XvfbCmd     func() []string
	VideoCmd    func(v VideoParams) []string
	// VoxlCmd replaces voxl's command line and selects it; the port is the one the agent will dial.
	VoxlCmd func(v VideoParams, port int) []string
}

// DefaultConfig is the browser inside a space VM.
func DefaultConfig() Config {
	return Config{
		Chromium: "chromium-browser", Xvfb: "Xvfb", Gst: "gst-launch-1.0", Voxl: "/usr/lib/turnpanel/voxl",
		User:       "tp-browser",
		ProfileDir: "/var/lib/turnpanel/browser", PersistDir: "/data/browser",
		Display: ":99", Width: 1280, Height: 1024,
		CAFile: "/space/.turnpanel/ca.pem", Certutil: "certutil",
	}
}

// VideoParams are the controls of the video stream (guest-agent.md section 3).
type VideoParams struct {
	On bool `json:"on"`
	// Bitrate in kbit/s; 0 keeps the current value (2500 to start).
	Bitrate int `json:"bitrate"`
	// FPS 0 keeps the current value (30 to start).
	FPS int `json:"fps"`
	// Keyframe asks for a keyframe now.
	Keyframe bool `json:"keyframe"`
	// Width and Height crop the display to the top left corner, the active tab's viewport. 0 means
	// the whole display.
	Width  int `json:"width"`
	Height int `json:"height"`
}

// Started is what browser.start answers.
type Started struct {
	CDPStream uint32 `json:"cdpStream"`
	// Display is the virtual display's size.
	Width  int `json:"width"`
	Height int `json:"height"`
}

// Manager owns the browser session. All methods are safe for concurrent use.
type Manager struct {
	cfg Config

	lifecycle sync.Mutex
	mu        sync.Mutex
	sink      Sink
	sess      *session
	nextID    uint32
}

func NewManager(cfg Config) *Manager {
	if cfg.Log == nil {
		cfg.Log = func(string, ...any) {}
	}
	return &Manager{cfg: cfg, nextID: firstStreamID}
}

// Available says whether the programs the browser needs are installed.
func (m *Manager) Available() bool {
	if m.cfg.ChromiumCmd != nil {
		return true
	}
	need := []string{m.cfg.Chromium, m.cfg.Xvfb}
	if !m.useVoxl() {
		need = append(need, m.cfg.Gst)
	}
	for _, p := range need {
		if _, err := exec.LookPath(p); err != nil {
			return false
		}
	}
	return true
}

type session struct {
	m         *Manager
	cdpPipe   io.WriteCloser // host to Chromium (its fd 3)
	chromium  *child
	xvfb      *child
	cdpStream uint32
	seq       uint64
	proxy     string

	vmu         sync.Mutex
	video       *videoRun
	vparams     VideoParams
	videoStream uint32
	// vseq numbers the video chunks across encoder restarts. It is atomic, not under vmu, because
	// stopping the encoder holds vmu while it waits for the pump to finish sending.
	vseq    atomic.Uint64
	lastKey time.Time
	dead    chan struct{}
}

// Start starts the browser, or attaches the new connection to the one that is running. proxy is the
// egress proxy's address (host:port), passed to Chromium; empty means none.
func (m *Manager) Start(sink Sink, proxy string) (Started, error) {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sink = sink
	if m.sess != nil {
		select {
		case <-m.sess.dead:
			m.sess = nil
		default:
			return Started{CDPStream: m.sess.cdpStream, Width: m.cfg.Width, Height: m.cfg.Height}, nil
		}
	}
	s, err := m.startSession(proxy)
	if err != nil {
		return Started{}, err
	}
	m.sess = s
	return Started{CDPStream: s.cdpStream, Width: m.cfg.Width, Height: m.cfg.Height}, nil
}

func (m *Manager) startSession(proxy string) (*session, error) {
	if !m.Available() {
		return nil, protocol.Errf(protocol.CodeNotImplemented,
			"This space needs Chromium and a display. Install the browser and desktop package sets with space.env.add.")
	}
	if err := m.prepareProfile(); err != nil {
		return nil, protocol.Errf(protocol.CodeInternal, "could not prepare the browser profile: %v", err)
	}
	if err := m.reclaimBrowser(); err != nil {
		return nil, err
	}
	if err := m.suppressPrompts(); err != nil {
		return nil, err
	}
	m.importCA()
	s := &session{m: m, cdpStream: m.nextID, proxy: proxy, dead: make(chan struct{})}
	m.nextID += 2 // one stream for DevTools, the next for video

	s.videoStream = s.cdpStream + 1
	xcmd := m.xvfbArgv()
	if len(xcmd) > 0 {
		x, err := m.launch(spec{argv: xcmd, env: m.env()})
		if err != nil {
			return nil, protocol.Errf(protocol.CodeInternal, "could not start the virtual display: %v", err)
		}
		s.xvfb = x
		// Xvfb needs a moment to create its socket; Chromium retries the connection itself, but
		// the video pipeline does not.
		waitForDisplay(m.cfg.Display, x.done, 3*time.Second)
	}

	// Chromium reads DevTools requests on fd 3 and writes replies on fd 4.
	reqR, reqW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	resR, resW, err := os.Pipe()
	if err != nil {
		reqR.Close()
		reqW.Close()
		return nil, err
	}
	toChromium, fromChromium, chromiumReads, chromiumWrites := reqW, resR, reqR, resW
	c, err := m.launch(spec{
		argv: m.chromiumArgv(proxy), env: m.env(),
		extra: []*os.File{chromiumReads, chromiumWrites},
	})
	chromiumReads.Close()
	chromiumWrites.Close()
	if err != nil {
		toChromium.Close()
		fromChromium.Close()
		if s.xvfb != nil {
			s.xvfb.kill()
		}
		return nil, protocol.Errf(protocol.CodeInternal, "could not start the browser: %v", err)
	}
	s.chromium, s.cdpPipe = c, toChromium

	go s.relayCDP(fromChromium)
	go func() {
		<-c.done
		toChromium.Close()
		s.stopVideo()
		if s.xvfb != nil {
			s.xvfb.terminate(time.Second)
		}
		close(s.dead)
		m.mu.Lock()
		sink := m.sink
		m.mu.Unlock()
		if sink != nil {
			_ = sink.SendEvent("browser.exited", map[string]any{"cdpStream": s.cdpStream})
		}
	}()
	return s, nil
}

// relayCDP copies what Chromium writes on its DevTools pipe to the host. The bytes keep Chromium's
// own framing (messages end with a NUL), which the host splits on, so a message larger than a
// chunk simply spans several.
func (s *session) relayCDP(r io.ReadCloser) {
	defer r.Close()
	buf := make([]byte, chunkSize)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			s.seq++
			s.m.mu.Lock()
			sink := s.m.sink
			s.m.mu.Unlock()
			if sink != nil {
				_ = sink.SendData(s.cdpStream, s.seq, buf[:n])
			}
		}
		if err != nil {
			return
		}
	}
}

// Write delivers bytes the host sent on the DevTools stream to Chromium. Streams that are not the
// browser's are ignored.
func (m *Manager) Write(stream uint32, data []byte) {
	m.mu.Lock()
	s := m.sess
	m.mu.Unlock()
	if s == nil || stream != s.cdpStream {
		return
	}
	_, _ = s.cdpPipe.Write(data)
}

// Stop ends the browser, the display and the encoder. Sign-ins stay in the profile.
func (m *Manager) Stop() {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	m.mu.Lock()
	s := m.sess
	m.sess = nil
	m.mu.Unlock()
	if s == nil {
		return
	}
	s.stopVideo()
	s.chromium.terminate(5 * time.Second)
	<-s.dead
}

// Detach is called when the connection to the host closed. The browser keeps running (the server
// may only be restarting), but nobody is watching any more.
func (m *Manager) Detach(sink Sink) {
	m.mu.Lock()
	s := m.sess
	if m.sink == sink {
		m.sink = nil
	}
	m.mu.Unlock()
	if s != nil {
		s.stopVideo()
	}
}

// Video turns the video stream on or off and adjusts it. Changing the bitrate, the frame rate, the
// crop or asking for a keyframe restarts the encoder, which begins with a keyframe.
func (m *Manager) Video(p VideoParams) (uint32, error) {
	m.mu.Lock()
	s := m.sess
	m.mu.Unlock()
	if s == nil {
		return 0, protocol.Errf(protocol.CodeNotFound, "the browser is not running. Call browser.start first.")
	}
	return s.setVideo(p)
}

func (s *session) setVideo(p VideoParams) (uint32, error) {
	s.vmu.Lock()
	defer s.vmu.Unlock()
	if !p.On {
		s.stopVideoLocked()
		return s.videoStream, nil
	}
	cur := s.vparams
	if cur.Bitrate == 0 {
		cur.Bitrate = 2500
	}
	if cur.FPS == 0 {
		cur.FPS = 30
	}
	next := cur
	if p.Bitrate > 0 {
		next.Bitrate = clamp(p.Bitrate, 500, 6000)
	}
	if p.FPS > 0 {
		next.FPS = clamp(p.FPS, 15, 30)
	}
	next.Width, next.Height = p.Width, p.Height
	next.On = true
	// voxl takes a new bitrate and a keyframe request while it runs; only a new size or frame rate
	// starts it again. A run that has ended is started again whatever was asked.
	if run := s.video; run != nil && run.live != nil && !closed(run.done) &&
		next.Width == cur.Width && next.Height == cur.Height && next.FPS == cur.FPS {
		s.vparams = next
		if next.Bitrate != cur.Bitrate {
			run.live.setBitrate(next.Bitrate)
		}
		if p.Keyframe {
			run.live.keyframe(time.Now())
		}
		return s.videoStream, nil
	}
	changed := s.video == nil || next != cur
	if s.video != nil && s.video.live != nil && closed(s.video.done) {
		// The encoder ended by itself: start it again now, not after a keyframe request's grace.
		s.lastKey = time.Time{}
		changed = true
	}
	if p.Keyframe {
		// One restart per second at most: a keyframe is a restart, and a stream of requests from a
		// struggling viewer must not turn into a stream of restarts.
		if s.video != nil && time.Since(s.lastKey) < time.Second && !changed {
			return s.videoStream, nil
		}
		changed = true
	}
	if !changed {
		return s.videoStream, nil
	}
	s.stopVideoLocked()
	s.vparams = next
	if err := s.startVideoLocked(next); err != nil {
		return 0, err
	}
	s.lastKey = time.Now()
	return s.videoStream, nil
}

func closed(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func (s *session) stopVideo() {
	s.vmu.Lock()
	s.stopVideoLocked()
	s.vmu.Unlock()
}

func (s *session) stopVideoLocked() {
	if s.video != nil {
		s.video.stop()
		s.video = nil
	}
}

type videoRun struct {
	c    *child
	done chan struct{}
	// live is the connection to voxl, nil for a GStreamer run.
	live *voxlLive
}

func (v *videoRun) stop() {
	if v.live != nil {
		v.live.close()
	}
	v.c.kill()
	<-v.done
}

func (s *session) startVideoLocked(p VideoParams) error {
	if p.Width == 0 || p.Height == 0 {
		p.Width, p.Height = s.m.cfg.Width, s.m.cfg.Height
	}
	p.Width, p.Height = min(p.Width, s.m.cfg.Width), min(p.Height, s.m.cfg.Height)
	// H.264 wants even sizes.
	p.Width, p.Height = p.Width&^1, p.Height&^1
	if s.m.useVoxl() {
		return s.startVoxlLocked(p)
	}
	c, err := s.m.launch(spec{argv: s.m.videoArgv(p), env: s.m.env(), stdout: true})
	if err != nil {
		return protocol.Errf(protocol.CodeInternal, "could not start the video encoder: %v", err)
	}
	run := &videoRun{c: c, done: make(chan struct{})}
	s.video = run
	s.m.mu.Lock()
	sink := s.m.sink
	s.m.mu.Unlock()
	if sink != nil {
		_ = sink.SendEvent("browser.video", map[string]any{
			"stream": s.videoStream, "width": p.Width, "height": p.Height, "fps": p.FPS, "bitrate": p.Bitrate,
		})
	}
	go s.pumpVideo(run, sink)
	return nil
}

// pumpVideo reads the encoder's Annex B output, cuts it into frames and sends each as one data
// chunk: a 9 byte header (flags, bit 0 set on a keyframe; the time the frame was cut, in
// milliseconds since the epoch, as a uint64) and then the frame.
func (s *session) pumpVideo(run *videoRun, sink Sink) {
	defer close(run.done)
	chunks := make(chan []byte, 16)
	go func() {
		defer close(chunks)
		buf := make([]byte, chunkSize)
		for {
			n, err := run.c.stdout.Read(buf)
			if n > 0 {
				chunks <- append([]byte(nil), buf[:n]...)
			}
			if err != nil {
				return
			}
		}
	}()
	var sp Splitter
	send := func(frames []Frame) {
		for _, f := range frames {
			payload := make([]byte, 9+len(f.Data))
			if f.Keyframe {
				payload[0] = 1
			}
			binary.BigEndian.PutUint64(payload[1:], uint64(time.Now().UnixMilli()))
			copy(payload[9:], f.Data)
			// Frames larger than a data frame can carry are not expected at this resolution
			// (a keyframe at 6 Mbit/s is tens of kilobytes); drop one rather than break the link.
			if len(payload) > protocol.MaxDataPayload {
				continue
			}
			seq := s.vseq.Add(1)
			if sink != nil {
				_ = sink.SendData(s.videoStream, seq, payload)
			}
		}
	}
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		select {
		case b, ok := <-chunks:
			if !ok {
				return
			}
			send(sp.Push(b))
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(quiet)
		case <-timer.C:
			send(sp.Flush())
		}
	}
}

func (m *Manager) env() []string {
	env := []string{
		"HOME=" + m.cfg.ProfileDir, "DISPLAY=" + m.cfg.Display, "LANG=C.UTF-8",
		"PATH=" + os.Getenv("PATH"), "XDG_RUNTIME_DIR=/tmp", "TMPDIR=/tmp",
		// There is no session bus in the VM; saying so stops Chromium trying (and logging) every few milliseconds.
		"DBUS_SESSION_BUS_ADDRESS=disabled:",
	}
	return env
}

func (m *Manager) xvfbArgv() []string {
	if m.cfg.XvfbCmd != nil {
		return m.cfg.XvfbCmd()
	}
	// -ac: no access control, so the encoder and Chromium (both tp-browser) connect without an
	// authority file. The display listens on a Unix socket only; every process in the VM is a
	// member of the same space and already shares the browser's cookies through the tools.
	args := []string{m.cfg.Xvfb, m.cfg.Display, "-screen", "0",
		fmt.Sprintf("%dx%dx24", m.cfg.Width, m.cfg.Height), "-ac", "-nolisten", "tcp", "+extension", "DAMAGE"}
	if m.useVoxl() {
		// The framebuffer in shared memory, which the encoder reads in place instead of asking the server for each frame.
		args = append(args, "-shmem")
	}
	return args
}

func (m *Manager) chromiumArgv(proxy string) []string {
	if m.cfg.ChromiumCmd != nil {
		return m.cfg.ChromiumCmd(m.cfg.ProfileDir, proxy)
	}
	args := []string{m.cfg.Chromium,
		"--user-data-dir=" + m.cfg.ProfileDir,
		"--remote-debugging-pipe",
		"--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage", "--log-level=3",
		// The VM is the sandbox, and the guest kernel may lack the namespaces Chromium's own needs.
		"--no-sandbox",
		"--disable-background-networking", "--disable-sync", "--disable-features=Translate,MediaRouter,AutofillServerCommunication,AutofillEnableAccountWalletStorage,PasswordManagerOnboarding,PasswordLeakDetection,DownloadBubble,DownloadBubbleV2,SigninPromo",
		"--disable-save-password-bubble", "--disable-session-crashed-bubble",
		"--disable-popup-blocking", "--disable-notifications", "--deny-permission-prompts", "--disable-infobars",
		"--password-store=basic", "--use-mock-keychain",
		"--window-position=0,0", fmt.Sprintf("--window-size=%d,%d", m.cfg.Width, m.cfg.Height),
		"--kiosk",
	}
	if proxy != "" {
		args = append(args, "--proxy-server="+proxy)
	}
	return append(args, "about:blank")
}

func (m *Manager) videoArgv(p VideoParams) []string {
	if m.cfg.VideoCmd != nil {
		return m.cfg.VideoCmd(p)
	}
	// ximagesrc with XDamage reads only what changed from the display. x264enc is set for latency:
	// no B-frames, no lookahead, one slice per frame, a keyframe every 4 seconds, SPS/PPS repeated
	// with each keyframe (x264's default in Annex B) and an access unit delimiter on every frame (the splitter needs it).
	// Constrained baseline is what every WebCodecs decoder accepts.
	crop := fmt.Sprintf("endx=%d endy=%d", p.Width-1, p.Height-1)
	pipeline := fmt.Sprintf(
		"ximagesrc display-name=%s use-damage=true show-pointer=false %s ! "+
			"video/x-raw,framerate=%d/1 ! videoconvert ! "+
			"x264enc tune=zerolatency speed-preset=ultrafast bframes=0 rc-lookahead=0 sliced-threads=false threads=1 "+
			"key-int-max=%d bitrate=%d vbv-buf-capacity=400 aud=true byte-stream=true cabac=false ! "+
			"video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au ! fdsink fd=1 sync=false",
		m.cfg.Display, crop, p.FPS, p.FPS*4, p.Bitrate)
	return append([]string{m.cfg.Gst, "-q"}, strings.Fields(pipeline)...)
}

// runAsBrowser runs one short program as the browser's user and waits for it. False when it failed.
func (m *Manager) runAsBrowser(argv ...string) bool {
	c, err := m.launch(spec{argv: argv, env: m.env()})
	if err != nil {
		m.cfg.Log("browser: could not run %s: %v", argv[0], err)
		return false
	}
	select {
	case <-c.done:
		return true
	case <-time.After(10 * time.Second):
		c.kill()
		return false
	}
}

// importCA makes Chromium trust the space's egress CA, so pages load through the proxy's HTTPS interception.
// It is best effort: without the tool or the file the browser still starts and HTTPS pages show a certificate error.
func (m *Manager) importCA() {
	if m.cfg.CAFile == "" {
		return
	}
	if _, err := os.Stat(m.cfg.CAFile); err != nil {
		return
	}
	certutil, err := exec.LookPath(m.cfg.Certutil)
	if err != nil {
		m.cfg.Log("browser: %s is not installed, so Chromium will not trust the space's CA", m.cfg.Certutil)
		return
	}
	dir := filepath.Join(m.cfg.ProfileDir, ".pki", "nssdb")
	db := "sql:" + dir
	if !m.runAsBrowser("mkdir", "-p", dir) {
		return
	}
	if _, err := os.Stat(filepath.Join(dir, "cert9.db")); err != nil {
		m.runAsBrowser(certutil, "-d", db, "-N", "--empty-password")
	}
	// Replace any older copy, so a rotated CA takes effect.
	m.runAsBrowser(certutil, "-d", db, "-D", "-n", "turnpanel-space-ca")
	m.runAsBrowser(certutil, "-d", db, "-A", "-n", "turnpanel-space-ca", "-t", "C,,", "-i", m.cfg.CAFile)
}
