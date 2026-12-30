//go:build unix

package agent

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/vmsetup"
)

func TestLoadConfigRemovesTheTokenFromTheEnvironment(t *testing.T) {
	env := mapEnv{EnvToken: "secret", EnvSocket: "/tmp/s", EnvRoot: "/tmp/r"}
	cfg, err := LoadConfig(env, "host", "vm")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Token != "secret" {
		t.Fatal("token not read")
	}
	if _, still := env[EnvToken]; still {
		t.Fatal("the token must be unset right after reading")
	}
}

func TestLoadConfigValidation(t *testing.T) {
	if _, err := LoadConfig(mapEnv{}, "host", "vm"); err == nil {
		t.Error("missing token")
	}
	if _, err := LoadConfig(mapEnv{EnvToken: "x"}, "host", "vm"); err == nil {
		t.Error("host mode needs a socket and root")
	}
	if _, err := LoadConfig(mapEnv{EnvToken: "x"}, "weird", "vm"); err == nil {
		t.Error("unknown mode")
	}
	cfg, err := LoadConfig(mapEnv{EnvToken: "x", EnvPort: "2048"}, "vm", "vm")
	if err != nil || cfg.VsockPort != 2048 {
		t.Errorf("vsock port: %+v %v", cfg, err)
	}
	cfg, _ = LoadConfig(mapEnv{EnvToken: "x"}, "vm", "vm")
	if cfg.VsockPort != 1024 {
		t.Errorf("default vsock port %d", cfg.VsockPort)
	}
}

// fakeHost plays the server's side: it accepts guest connections, checks the
// token and lets the test make calls.
type fakeHost struct {
	t     *testing.T
	ln    net.Listener
	token string

	mu      sync.Mutex
	conn    *protocol.Conn
	nextID  uint64
	pending map[uint64]chan protocol.Res
	data    []dataFrame
	events  []protocol.Evt
	conns   chan struct{}
}

type dataFrame struct {
	stream uint32
	seq    uint64
	data   string
}

func newFakeHost(t *testing.T, sock, token string) *fakeHost {
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	h := &fakeHost{t: t, ln: ln, token: token, pending: map[uint64]chan protocol.Res{}, conns: make(chan struct{}, 8)}
	t.Cleanup(func() { ln.Close() })
	go h.accept()
	return h
}

func (h *fakeHost) accept() {
	for {
		c, err := h.ln.Accept()
		if err != nil {
			return
		}
		conn := protocol.NewConn(c)
		f, err := conn.Read()
		if err != nil {
			conn.Close()
			continue
		}
		var auth protocol.Auth
		_ = json.Unmarshal(f.Control, &auth)
		if auth.T != "auth" || auth.Token != h.token || auth.Protocol != protocol.Version {
			conn.Close()
			continue
		}
		_ = conn.SendControl(protocol.Res{T: "res", ID: 0, Result: struct{}{}})
		h.mu.Lock()
		h.conn = conn
		h.mu.Unlock()
		h.conns <- struct{}{}
		go h.read(conn)
	}
}

func (h *fakeHost) read(conn *protocol.Conn) {
	for {
		f, err := conn.Read()
		if err != nil {
			return
		}
		h.mu.Lock()
		if f.Type == protocol.TypeData {
			h.data = append(h.data, dataFrame{f.Stream, f.Seq, string(f.Data)})
			h.mu.Unlock()
			continue
		}
		kind, _ := protocol.Kind(f.Control)
		switch kind {
		case "res":
			var res protocol.Res
			var raw struct {
				protocol.Res
				Result json.RawMessage `json:"result"`
			}
			_ = json.Unmarshal(f.Control, &raw)
			res = raw.Res
			res.Result = raw.Result
			if ch := h.pending[res.ID]; ch != nil {
				ch <- res
			}
		case "evt":
			var e protocol.Evt
			_ = json.Unmarshal(f.Control, &e)
			h.events = append(h.events, e)
		}
		h.mu.Unlock()
	}
}

func (h *fakeHost) waitConnected() {
	select {
	case <-h.conns:
	case <-time.After(5 * time.Second):
		h.t.Fatal("the agent did not connect")
	}
}

func (h *fakeHost) call(method string, params any) protocol.Res {
	h.t.Helper()
	h.mu.Lock()
	h.nextID++
	id := h.nextID
	ch := make(chan protocol.Res, 1)
	h.pending[id] = ch
	conn := h.conn
	h.mu.Unlock()
	raw, _ := json.Marshal(params)
	if err := conn.SendControl(protocol.Req{T: "req", ID: id, Method: method, Params: raw}); err != nil {
		h.t.Fatal(err)
	}
	select {
	case r := <-ch:
		return r
	case <-time.After(5 * time.Second):
		h.t.Fatalf("no response to %s", method)
		return protocol.Res{}
	}
}

func (h *fakeHost) result(res protocol.Res, v any) {
	h.t.Helper()
	if res.Error != nil {
		h.t.Fatalf("unexpected error: %+v", res.Error)
	}
	if v == nil {
		return
	}
	if err := json.Unmarshal(res.Result.(json.RawMessage), v); err != nil {
		h.t.Fatal(err)
	}
}

func (h *fakeHost) ack(stream uint32, seq uint64) {
	h.mu.Lock()
	conn := h.conn
	h.mu.Unlock()
	_ = conn.SendControl(protocol.Ack{T: "ack", Stream: stream, Seq: seq})
}

func (h *fakeHost) dropConnection() {
	h.mu.Lock()
	conn := h.conn
	h.data, h.events = nil, nil
	h.mu.Unlock()
	conn.Close()
}

func (h *fakeHost) output() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var b strings.Builder
	for _, d := range h.data {
		b.WriteString(d.data)
	}
	return b.String()
}

func (h *fakeHost) hasEvent(name string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, e := range h.events {
		if e.Event == name {
			return true
		}
	}
	return false
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

type rig struct {
	host *fakeHost
	root string
	done chan error
}

func startRig(t *testing.T) *rig {
	t.Helper()
	dir, err := os.MkdirTemp("", "tpg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	sock := filepath.Join(dir, "g.sock")
	h := newFakeHost(t, sock, "tok-123")
	cfg := Config{Mode: ModeHost, Token: "tok-123", Socket: sock, Root: filepath.Join(dir, "root")}
	a, err := New(cfg, log.New(io.Discard, "", 0))
	if err != nil {
		t.Fatal(err)
	}
	a.metricsEvery = 50 * time.Millisecond
	a.portsEvery = 50 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	h.waitConnected()
	return &rig{host: h, root: cfg.Root, done: done}
}

type startResult struct {
	ProcID string `json:"procId"`
	Stream uint32 `json:"stream"`
	PID    int    `json:"pid"`
}

func TestHelloStatusAndUnimplementedMethods(t *testing.T) {
	r := startRig(t)
	var hello struct {
		AgentVersion string `json:"agentVersion"`
		Protocol     int    `json:"protocol"`
		Mode         string `json:"mode"`
	}
	r.host.result(r.host.call("system.hello", nil), &hello)
	if hello.Protocol != 1 || hello.Mode != "host" || hello.AgentVersion == "" {
		t.Fatalf("%+v", hello)
	}
	var status struct {
		CPU struct{ Cores int } `json:"cpu"`
	}
	r.host.result(r.host.call("system.status", nil), &status)
	if status.CPU.Cores < 1 {
		t.Fatalf("%+v", status)
	}
	for _, m := range []string{"browser.start", "browser.stop", "browser.video", "fs.freeze", "fs.thaw", "env.apply", "env.packages"} {
		if res := r.host.call(m, map[string]any{"packages": []string{"git"}}); res.Error == nil || res.Error.Code != "not_implemented" {
			t.Errorf("%s: %+v", m, res.Error)
		}
	}
	waitFor(t, "metrics event", func() bool { return r.host.hasEvent("system.metrics") })
	waitFor(t, "ports event", func() bool { return r.host.hasEvent("ports.changed") })
}

func TestWrongTokenIsRejected(t *testing.T) {
	dir, _ := os.MkdirTemp("", "tpg")
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "g.sock")
	newFakeHost(t, sock, "right")
	a, _ := New(Config{Mode: ModeHost, Token: "wrong", Socket: sock, Root: filepath.Join(dir, "r"), GiveUpAfter: 300 * time.Millisecond}, log.New(io.Discard, "", 0))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := a.Run(ctx); err == nil {
		t.Fatal("the agent should give up when the host never accepts it")
	}
}

func TestStartProcessStreamsOutputThenExit(t *testing.T) {
	r := startRig(t)
	r.host.result(r.host.call("users.ensure", map[string]any{"user": "m-abc", "uid": 2001, "displayName": "Ada"}), nil)
	var sr startResult
	r.host.result(r.host.call("proc.start", map[string]any{
		"user": "m-abc", "argv": []string{"/bin/sh", "-c", "echo hello; exit 4"}, "cwd": "/work", "label": "test",
	}), &sr)
	waitFor(t, "exit", func() bool { return r.host.hasEvent("proc.exit") })
	if r.host.output() != "hello\n" {
		t.Fatalf("output %q", r.host.output())
	}
	r.host.mu.Lock()
	defer r.host.mu.Unlock()
	for _, e := range r.host.events {
		if e.Event == "proc.exit" {
			d := e.Data.(map[string]any)
			if d["procId"] != sr.ProcID || d["code"] != float64(4) {
				t.Fatalf("%+v", d)
			}
		}
	}
	if r.host.data[0].stream != sr.Stream {
		t.Fatal("data must carry the stream id from the response")
	}
}

func TestProcessSurvivesReconnectAndResumesAfterTheAckedSeq(t *testing.T) {
	r := startRig(t)
	r.host.result(r.host.call("users.ensure", map[string]any{"user": "m-abc", "uid": 2001, "displayName": "Ada"}), nil)
	var sr startResult
	r.host.result(r.host.call("proc.start", map[string]any{
		"user": "m-abc", "cwd": "/work",
		"argv": []string{"/bin/sh", "-c", "echo one; sleep 0.4; echo two; sleep 0.4; echo three; sleep 5"},
	}), &sr)
	waitFor(t, "first line", func() bool { return strings.Contains(r.host.output(), "one") })
	r.host.mu.Lock()
	first := r.host.data[0]
	r.host.mu.Unlock()
	r.host.ack(first.stream, first.seq)
	time.Sleep(50 * time.Millisecond)
	r.host.dropConnection()

	// The agent dials again; the process is still there and still ours.
	r.host.waitConnected()
	var list []struct {
		ProcID string `json:"procId"`
		Exited bool   `json:"exited"`
	}
	r.host.result(r.host.call("proc.list", nil), &list)
	if len(list) != 1 || list[0].ProcID != sr.ProcID || list[0].Exited {
		t.Fatalf("list %+v", list)
	}
	time.Sleep(1 * time.Second) // output continues while nobody is attached
	var at startResult
	r.host.result(r.host.call("proc.attach", map[string]any{"procId": sr.ProcID, "afterSeq": first.seq}), &at)
	waitFor(t, "replay", func() bool { return strings.Contains(r.host.output(), "three") })
	if got := r.host.output(); got != "two\nthree\n" {
		t.Fatalf("replayed %q, expected only what came after the acked seq", got)
	}
	r.host.result(r.host.call("proc.signal", map[string]any{"procId": sr.ProcID, "signal": "SIGKILL"}), nil)
	waitFor(t, "exit", func() bool { return r.host.hasEvent("proc.exit") })
}

func TestFileMethodsStayInsideTheMappedFolders(t *testing.T) {
	r := startRig(t)
	h := r.host
	h.result(h.call("users.ensure", map[string]any{"user": "m-abc", "uid": 2001}), nil)
	h.result(h.call("fs.mkdir", map[string]any{"user": "m-abc", "path": "/work/new-folder"}), nil)
	if st, err := os.Stat(filepath.Join(r.root, "work/new-folder")); err != nil || !st.IsDir() {
		t.Fatal("fs.mkdir should create a folder in the mapped work tree")
	}
	if res := h.call("fs.mkdir", map[string]any{"user": "m-abc", "path": "/work/new-folder"}); res.Error == nil {
		t.Fatal("fs.mkdir must refuse an existing folder")
	}
	h.result(h.call("fs.write", map[string]any{"user": "m-abc", "path": "/work/a/b.txt", "bytes": []byte("hi"), "makeDirs": true}), nil)
	if res := h.call("fs.write", map[string]any{"user": "m-abc", "path": "/work/a/b.txt", "bytes": []byte("replacement"), "exclusive": true}); res.Error == nil {
		t.Fatal("exclusive fs.write must refuse an existing file")
	}
	if got, _ := os.ReadFile(filepath.Join(r.root, "work/a/b.txt")); string(got) != "hi" {
		t.Fatal("exclusive fs.write must preserve the existing file")
	}
	h.result(h.call("fs.copy", map[string]any{"user": "m-abc", "from": "/work/a/b.txt", "to": "/work/a/c.txt"}), nil)
	if got, _ := os.ReadFile(filepath.Join(r.root, "work/a/c.txt")); string(got) != "hi" {
		t.Fatal("fs.copy should preserve the file's bytes")
	}
	if res := h.call("fs.copy", map[string]any{"user": "m-abc", "from": "/work/a/b.txt", "to": "/work/a/c.txt"}); res.Error == nil {
		t.Fatal("fs.copy must refuse an existing file")
	}
	var read struct {
		Bytes []byte `json:"bytes"`
		EOF   bool   `json:"eof"`
	}
	h.result(h.call("fs.read", map[string]any{"user": "m-abc", "path": "/work/a/b.txt"}), &read)
	if string(read.Bytes) != "hi" || !read.EOF {
		t.Fatalf("%+v", read)
	}
	if got, _ := os.ReadFile(filepath.Join(r.root, "work/a/b.txt")); string(got) != "hi" {
		t.Fatal("the file should live under the mapped root")
	}
	for _, p := range []string{"/etc/passwd", "/space/../../etc/passwd", "/work/../../x"} {
		res := h.call("fs.read", map[string]any{"user": "m-abc", "path": p})
		if res.Error == nil || res.Error.Code != "forbidden" {
			t.Errorf("%s: %+v", p, res.Error)
		}
	}
}

func TestWriteSecretIsRemovedWhenTheJobsProcessEnds(t *testing.T) {
	r := startRig(t)
	h := r.host
	h.result(h.call("users.ensure", map[string]any{"user": "m-abc", "uid": 2001}), nil)
	h.result(h.call("fs.writeSecret", map[string]any{
		"user": "m-abc", "path": "/home/m-abc/.key", "bytes": []byte("k"), "mode": 0o600,
		"removeWith": map[string]any{"jobId": "job-1"},
	}), nil)
	real := filepath.Join(r.root, "home/m-abc/.key")
	if _, err := os.Stat(real); err != nil {
		t.Fatal("secret should exist right after delivery")
	}
	h.result(h.call("proc.start", map[string]any{
		"user": "m-abc", "jobId": "job-1", "cwd": "/home/m-abc",
		"argv": []string{"/bin/sh", "-c", "cat .key; sleep 0.3"},
	}), nil)
	waitFor(t, "the process to read it", func() bool { return strings.Contains(h.output(), "k") })
	if _, err := os.Stat(real); err != nil {
		t.Fatal("the secret must stay while the process runs")
	}
	waitFor(t, "removal", func() bool { _, err := os.Stat(real); return err != nil })
}

func TestPackAndUnpackCopyAFolderInPieces(t *testing.T) {
	r := startRig(t)
	h := r.host
	var hello struct {
		Capabilities []string `json:"capabilities"`
	}
	h.result(h.call("system.hello", nil), &hello)
	if !strings.Contains(","+strings.Join(hello.Capabilities, ",")+",", ",fs.pack,") {
		t.Fatalf("capabilities %v", hello.Capabilities)
	}
	src := filepath.Join(r.root, "work/src")
	for rel, content := range map[string]string{"a.txt": "alpha", "node_modules/m/i.js": "module", "sub/b.txt": "beta"} {
		_ = os.MkdirAll(filepath.Join(src, filepath.Dir(rel)), 0o755)
		if err := os.WriteFile(filepath.Join(src, rel), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.Symlink("a.txt", filepath.Join(src, "l"))
	params := map[string]any{"root": "/work/src", "leaveOutRebuildable": true}

	var m struct{ Files, Bytes, RebuildableBytes, Links int }
	h.result(h.call("fs.pack", map[string]any{"root": "/work/src", "leaveOutRebuildable": true, "measure": true}), &m)
	if m.Files != 2 || m.Bytes != 9 || m.RebuildableBytes != 6 || m.Links != 1 {
		t.Fatalf("measure %+v", m)
	}
	for _, root := range []string{"/etc", "/work/../../etc"} {
		if res := h.call("fs.pack", map[string]any{"root": root}); res.Error == nil || res.Error.Code != "forbidden" {
			t.Errorf("%s: %+v", root, res.Error)
		}
	}
	if res := h.call("fs.pack", map[string]any{"root": "/work/missing"}); res.Error == nil || res.Error.Code != "not_found" {
		t.Errorf("missing root: %+v", res.Error)
	}

	var started struct {
		PackID string `json:"packId"`
	}
	h.result(h.call("fs.pack", params), &started)
	var up struct {
		UnpackID string `json:"unpackId"`
	}
	h.result(h.call("fs.unpack", map[string]any{"root": "/work/dst"}), &up)
	for {
		var piece struct {
			Bytes []byte `json:"bytes"`
			EOF   bool   `json:"eof"`
		}
		h.result(h.call("fs.pack", map[string]any{"packId": started.PackID}), &piece)
		var counts struct{ Files, Dirs, Links int }
		h.result(h.call("fs.unpack", map[string]any{"unpackId": up.UnpackID, "bytes": piece.Bytes, "eof": piece.EOF}), &counts)
		if piece.EOF {
			if counts.Files != 2 || counts.Dirs != 1 || counts.Links != 1 {
				t.Fatalf("counts %+v", counts)
			}
			break
		}
	}
	dst := filepath.Join(r.root, "work/dst")
	if got, _ := os.ReadFile(filepath.Join(dst, "sub/b.txt")); string(got) != "beta" {
		t.Fatal("sub/b.txt was not copied")
	}
	if got, _ := os.Readlink(filepath.Join(dst, "l")); got != "a.txt" {
		t.Fatal("the link was not copied as a link")
	}
	if _, err := os.Stat(filepath.Join(dst, "node_modules")); err == nil {
		t.Fatal("node_modules should be left out")
	}
	if res := h.call("fs.pack", map[string]any{"packId": started.PackID}); res.Error == nil || res.Error.Code != "not_found" {
		t.Fatalf("the pack should be gone: %+v", res.Error)
	}
	h.result(h.call("fs.unpack", map[string]any{"root": "/work/dst2"}), &up)
	h.result(h.call("fs.unpack", map[string]any{"unpackId": up.UnpackID, "cancel": true}), nil)
	if res := h.call("fs.unpack", map[string]any{"unpackId": up.UnpackID, "eof": true}); res.Error == nil || res.Error.Code != "not_found" {
		t.Fatalf("the unpack should be gone: %+v", res.Error)
	}
}

func TestRootFileMethodsMoveCheckAndRemove(t *testing.T) {
	r := startRig(t)
	h := r.host
	var hello struct {
		Capabilities []string `json:"capabilities"`
	}
	h.result(h.call("system.hello", nil), &hello)
	if !strings.Contains(","+strings.Join(hello.Capabilities, ",")+",", ",fs.move,") {
		t.Fatalf("capabilities %v", hello.Capabilities)
	}
	tmp := filepath.Join(r.root, "work/.turnpanel-restore-r1")
	if err := os.MkdirAll(tmp, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "site.html"), []byte("<p>restored</p>"), 0o640); err != nil {
		t.Fatal(err)
	}
	var ex struct {
		Exists bool `json:"exists"`
	}
	h.result(h.call("fs.exists", map[string]any{"path": "/work/.turnpanel-restore-r1/site.html"}), &ex)
	if !ex.Exists {
		t.Fatal("fs.exists should see the file")
	}
	h.result(h.call("fs.exists", map[string]any{"path": "/work/site/site.html"}), &ex)
	if ex.Exists {
		t.Fatal("fs.exists should not see a missing file")
	}
	h.result(h.call("fs.move", map[string]any{"from": "/work/.turnpanel-restore-r1/site.html", "to": "/work/site/site.html"}), nil)
	if got, _ := os.ReadFile(filepath.Join(r.root, "work/site/site.html")); string(got) != "<p>restored</p>" {
		t.Fatal("fs.move should put the file in place, making its folder")
	}
	for _, c := range []struct {
		method string
		params map[string]any
		code   string
	}{
		{"fs.move", map[string]any{"from": "/work/site/site.html", "to": "/work/site/site.html"}, "invalid_input"},
		{"fs.move", map[string]any{"from": "/work", "to": "/work/old"}, "forbidden"},
		{"fs.move", map[string]any{"from": "/work/site", "to": "/etc/site"}, "forbidden"},
		{"fs.move", map[string]any{"from": "/work/nothing", "to": "/work/else"}, "not_found"},
		{"fs.move", map[string]any{"from": "work/site", "to": "/work/else"}, "invalid_input"},
		{"fs.remove", map[string]any{"path": "/"}, "forbidden"},
		{"fs.remove", map[string]any{"path": "/work/site/../.."}, "invalid_input"},
		// Host mode has no /data: the mapper refuses it.
		{"fs.exists", map[string]any{"path": "/data/x"}, "forbidden"},
	} {
		if res := h.call(c.method, c.params); res.Error == nil || res.Error.Code != c.code {
			t.Errorf("%s %v: %+v, want %s", c.method, c.params, res.Error, c.code)
		}
	}
	h.result(h.call("fs.remove", map[string]any{"path": "/work/.turnpanel-restore-r1"}), nil)
	h.result(h.call("fs.remove", map[string]any{"path": "/work/.turnpanel-restore-r1"}), nil)
	if _, err := os.Lstat(tmp); !os.IsNotExist(err) {
		t.Fatal("fs.remove should take the folder away")
	}
}

func TestPortProbeReachesAServiceAndRejectsInvalidPorts(t *testing.T) {
	r := startRig(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			conn.Close()
		}
	}()
	var result struct {
		Reachable bool `json:"reachable"`
	}
	r.host.result(r.host.call("ports.probe", map[string]any{"port": port}), &result)
	if !result.Reachable {
		t.Fatal("healthy service was reported unreachable")
	}
	listener.Close()
	// macOS can briefly complete a connection queued before the listener closed.
	waitFor(t, "the closed service to become unreachable", func() bool {
		r.host.result(r.host.call("ports.probe", map[string]any{"port": port}), &result)
		return !result.Reachable
	})
	for _, invalid := range []int{0, -1, 65536} {
		res := r.host.call("ports.probe", map[string]any{"port": invalid})
		if res.Error == nil || res.Error.Code != protocol.CodeInvalidInput {
			t.Fatalf("invalid port accepted: %d", invalid)
		}
	}
}

func TestPortProbeChecksTheGuestInterfaceInsteadOfLoopback(t *testing.T) {
	address := netip.MustParsePrefix("127.0.0.2/8")
	if runtime.GOOS == "darwin" {
		// macOS only configures a single IPv4 loopback address by default.
		address = netip.MustParsePrefix("::1/128")
	}
	loopback, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer loopback.Close()
	port := loopback.Addr().(*net.TCPAddr).Port
	raw, _ := json.Marshal(map[string]int{"port": port})
	for _, mode := range []Mode{ModeVM, ModeContainer} {
		a := &Agent{cfg: Config{Mode: mode, VM: vmsetup.Options{GuestAddr: address}}}
		result, err := a.dispatch(nil, "ports.probe", raw, 0)
		if err != nil {
			t.Fatal(err)
		}
		if result.result.(map[string]any)["reachable"] != false {
			t.Fatal("a loopback-only service was reported reachable on the guest interface")
		}
	}
	guest, err := net.Listen("tcp", net.JoinHostPort(address.Addr().String(), strconv.Itoa(port)))
	if err != nil {
		t.Fatal(err)
	}
	defer guest.Close()
	go func() {
		conn, err := guest.Accept()
		if err == nil {
			conn.Close()
		}
	}()
	a := &Agent{cfg: Config{Mode: ModeVM, VM: vmsetup.Options{GuestAddr: address}}}
	result, err := a.dispatch(nil, "ports.probe", raw, 0)
	if err != nil {
		t.Fatal(err)
	}
	if result.result.(map[string]any)["reachable"] != true {
		t.Fatal("service on the guest interface was reported unreachable")
	}
}
