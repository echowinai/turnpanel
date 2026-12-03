//go:build unix

package agent

import (
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
	"testing"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/browser"
)

// The host talks to Chromium through data frames on the stream browser.start announces.
func TestBrowserDevToolsRelayThroughTheAgent(t *testing.T) {
	dir, err := os.MkdirTemp("", "tpg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	sock := filepath.Join(dir, "g.sock")
	h := newFakeHost(t, sock, "tok")
	cfg := Config{
		Mode: ModeHost, Token: "tok", Socket: sock, Root: filepath.Join(dir, "root"),
		Browser: &browser.Config{
			ProfileDir: filepath.Join(dir, "profile"), Display: ":78", Width: 320, Height: 200,
			ChromiumCmd: func(string, string) []string { return []string{"/bin/sh", "-c", "exec cat <&3 >&4"} },
			XvfbCmd:     func() []string { return nil },
			VideoCmd:    func(browser.VideoParams) []string { return []string{"/bin/sh", "-c", "sleep 30"} },
		},
	}
	a, err := New(cfg, log.New(io.Discard, "", 0))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	h.waitConnected()

	var hello struct {
		Capabilities []string `json:"capabilities"`
	}
	h.result(h.call("system.hello", nil), &hello)
	has := false
	for _, c := range hello.Capabilities {
		has = has || c == "browser"
	}
	if !has {
		t.Errorf("capabilities %v should include browser", hello.Capabilities)
	}

	var started struct {
		CDPStream uint32 `json:"cdpStream"`
	}
	h.result(h.call("browser.start", map[string]any{}), &started)
	h.mu.Lock()
	conn := h.conn
	h.mu.Unlock()
	if err := conn.SendData(started.CDPStream, 1, []byte(`{"id":1}`+"\x00")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the reply on the browser stream", func() bool { return h.output() == `{"id":1}`+"\x00" })

	var video struct {
		VideoStream uint32 `json:"videoStream"`
	}
	h.result(h.call("browser.video", map[string]any{"on": true}), &video)
	if video.VideoStream != started.CDPStream+1 {
		t.Errorf("video stream %d", video.VideoStream)
	}
	h.result(h.call("browser.stop", nil), nil)
	if res := h.call("browser.video", map[string]any{"on": true}); res.Error == nil || res.Error.Code != "not_found" {
		t.Errorf("video after stop: %+v", res.Error)
	}
}
