//go:build linux && sandboxvm

package sandbox

// An end-to-end check of a container on a real Linux kernel, with the real guest agent inside. It needs a
// base image and the helper built for this machine, so it runs only when asked:
//
//	TP_SANDBOX_HELPER=<turnpanel-sandbox> TP_SANDBOX_IMAGE=<base image> TP_SANDBOX_WORK=<empty folder> \
//	  go test -tags sandboxvm -run TestAContainer ./internal/sandbox
//
// images/base/test-containers.sh runs it inside a VM on a Mac.

import (
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// The helper starts its namespaced stages from this same binary, so the test binary must answer them.
func TestMain(m *testing.M) {
	if os.Getenv(stageVar) != "" {
		os.Exit(Main(os.Args[1:]))
	}
	os.Exit(m.Run())
}

func TestAContainerRunsAMembersProgramApartFromTheHost(t *testing.T) {
	helper, image, work := os.Getenv("TP_SANDBOX_HELPER"), os.Getenv("TP_SANDBOX_IMAGE"), os.Getenv("TP_SANDBOX_WORK")
	if helper == "" || image == "" || work == "" {
		t.Skip("set TP_SANDBOX_HELPER, TP_SANDBOX_IMAGE and TP_SANDBOX_WORK")
	}
	dirs := map[string]string{}
	for _, d := range []string{"data", "folder", "docs", "run", "logs", "images"} {
		dirs[d] = filepath.Join(work, d)
		if err := os.MkdirAll(dirs[d], 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dirs["docs"], "readme.txt"), []byte("shared from the host\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// gvproxy itself when TP_SANDBOX_GVPROXY names one; otherwise a stand-in that takes the greeting and
	// counts frames.
	netSock := filepath.Join(dirs["run"], "n.sock")
	greeted := make(chan string, 1)
	realNet := os.Getenv("TP_SANDBOX_GVPROXY")
	if realNet != "" {
		gv := exec.Command(realNet, "-listen-vfkit", "unixgram://"+netSock, "-mtu", "1500", "-ssh-port", "-1")
		gv.Stdout, gv.Stderr = os.Stderr, os.Stderr
		if err := gv.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = gv.Process.Kill() }()
		for i := 0; i < 100; i++ {
			if _, err := os.Stat(netSock); err == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		greeted <- "VFKT"
	}
	gv, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: filepath.Join(dirs["run"], "unused.sock"), Net: "unixgram"})
	if realNet == "" {
		_ = gv.Close()
		gv, err = net.ListenUnixgram("unixgram", &net.UnixAddr{Name: netSock, Net: "unixgram"})
	}
	if err != nil {
		t.Fatal(err)
	}
	defer gv.Close()
	go func() {
		buf := make([]byte, 65536)
		n, _, err := gv.ReadFromUnix(buf)
		if err == nil {
			greeted <- string(buf[:n])
		}
		for {
			if _, _, err := gv.ReadFromUnix(buf); err != nil {
				return
			}
		}
	}()

	// In a folder of its own, as the server keeps it (the container sees that folder).
	guestSock := filepath.Join(dirs["run"], "g", "g.sock")
	if err := os.Mkdir(filepath.Dir(guestSock), 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", guestSock)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	cfg := Config{
		SpaceID: "space_vmtest", Vcpus: 1, MemoryMiB: 512,
		Image: image, Rootfs: filepath.Join(dirs["images"], "base.rootfs"), Data: dirs["data"],
		Shares: []Share{
			{Tag: "space", Path: dirs["folder"], Kind: "space", ExpectedPath: dirs["folder"]},
			{Tag: "docs", Path: dirs["docs"], Kind: "granted", ReadOnly: true},
		},
		GuestSocket: guestSock,
		Network:     Network{Socket: netSock, Local: filepath.Join(dirs["run"], "c.sock"), Mac: "5a:94:ef:e4:0c:ee"},
		Exec:        Exec{Path: "/usr/lib/turnpanel/tp-guest", Args: []string{"-mode", "container"}},
		Env: map[string]string{
			"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root",
			"TP_GUEST_MODE": "container", "TP_GUEST_IMAGE_VERSION": "vmtest", "TP_GUEST_POLICY": "open",
			"TP_GUEST_HOSTNAME": "space-vmtest", "TP_GUEST_SHARES": "docs=ro",
		},
		Console:   filepath.Join(dirs["logs"], "console.log"),
		Protected: Protected{DataDir: filepath.Join(work, "nonexistent"), Home: "/nonexistent-home"},
	}
	// An agent newer than the image's (a build being tested) comes in through a share of its own.
	if agent := os.Getenv("TP_SANDBOX_AGENT"); agent != "" {
		cfg.Shares = append(cfg.Shares, Share{Tag: "tools", Path: filepath.Dir(agent), Kind: "granted", ReadOnly: true})
		cfg.Exec.Path = "/mnt/tools/" + filepath.Base(agent)
		cfg.Env["TP_GUEST_SHARES"] = "docs=ro,tools=ro"
	}
	b, _ := json.Marshal(cfg)
	configPath := filepath.Join(dirs["run"], "sandbox.json")
	if err := os.WriteFile(configPath, b, 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(helper, configPath)
	cmd.Env = append(os.Environ(), TokenVar+"=vmtest-token")
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() { ended <- cmd.Wait() }()
	console := func() string { b, _ := os.ReadFile(cfg.Console); return string(b) }

	type accepted struct {
		c   net.Conn
		err error
	}
	got := make(chan accepted, 1)
	go func() { c, err := ln.Accept(); got <- accepted{c, err} }()
	var raw net.Conn
	select {
	case a := <-got:
		if a.err != nil {
			t.Fatal(a.err)
		}
		raw = a.c
	case err := <-ended:
		t.Fatalf("the helper ended before the agent connected (%v):\n%s", err, console())
	case <-time.After(5 * time.Minute):
		t.Fatalf("the agent never connected:\n%s", console())
	}
	conn := protocol.NewConn(raw)
	f, err := conn.Read()
	if err != nil || !strings.Contains(string(f.Control), "vmtest-token") {
		t.Fatalf("the agent's first frame should present the token: %s %v", f.Control, err)
	}
	if err := conn.SendControl(protocol.Res{T: "res", ID: 0, Result: map[string]bool{"ok": true}}); err != nil {
		t.Fatal(err)
	}
	select {
	case g := <-greeted:
		if g != "VFKT" {
			t.Errorf("gvproxy was greeted with %q", g)
		}
	case <-time.After(5 * time.Second):
		t.Error("the helper never connected to gvproxy")
	}

	var nextID uint64 = 1
	call := func(method string, params any) json.RawMessage {
		t.Helper()
		p, _ := json.Marshal(params)
		id := nextID
		nextID++
		if err := conn.SendControl(protocol.Req{T: "req", ID: id, Method: method, Params: p}); err != nil {
			t.Fatal(err)
		}
		for {
			f, err := conn.Read()
			if err != nil {
				t.Fatalf("%s: %v\n%s", method, err, console())
			}
			if f.Type != protocol.TypeControl {
				continue
			}
			var res struct {
				T      string          `json:"t"`
				ID     uint64          `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  *protocol.Error `json:"error"`
			}
			if json.Unmarshal(f.Control, &res) == nil && res.T == "res" && res.ID == id {
				if res.Error != nil {
					t.Fatalf("%s: %v\n%s", method, res.Error, console())
				}
				return res.Result
			}
		}
	}

	hello := call("system.hello", map[string]any{})
	if !strings.Contains(string(hello), `"mode":"container"`) {
		t.Errorf("hello: %s", hello)
	}
	if os.Getenv("TP_SANDBOX_PACKAGES") == "1" {
		sync := func(names []string, offline bool) string {
			return string(call("env.packages", map[string]any{"action": "sync", "packages": names, "offline": offline}))
		}
		if !strings.Contains(string(call("env.packages", map[string]any{"action": "search", "query": "tree"})), `"tree"`) {
			t.Fatal("missing tree in search")
		}
		for _, offline := range []bool{false, true} {
			for range 2 {
				got := sync([]string{"tree", "git"}, offline)
				if !strings.Contains(got, `"tree":`) {
					t.Fatal(got)
				}
			}
			got := sync(nil, true)
			if strings.Contains(got, `"tree":`) || !strings.Contains(got, `"git":`) {
				t.Fatal(got)
			}
		}
	}
	call("users.ensure", map[string]any{"user": "m-sam", "uid": 2001, "displayName": "Sam Rivera"})
	script := `id -u; cat /proc/self/uid_map | tr -s ' ' | head -2; echo pid1=$(cat /proc/1/comm);
touch /work/made-here && echo work=ok; echo note > /space/note.txt && echo space=ok;
cat /mnt/docs/readme.txt; touch /mnt/docs/x 2>/dev/null || echo docs=readonly;
unshare -U true 2>/dev/null || echo userns=refused; hostname; ip -o link show eth0 | grep -o 'link/ether [0-9a-f:]*';
cat /proc/self/status | grep NoNewPrivs; echo memory.max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null);
nslookup example.org 192.168.127.1 >/dev/null 2>&1 && echo dns=ok`
	started := call("proc.start", map[string]any{"user": "m-sam", "argv": []string{"/bin/sh", "-c", script}, "cwd": "/work"})
	var info struct {
		ProcID string `json:"procId"`
	}
	_ = json.Unmarshal(started, &info)
	call("proc.attach", map[string]any{"procId": info.ProcID, "afterSeq": 0, "afterStderrSeq": 0})
	var out strings.Builder
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		f, err := conn.Read()
		if err != nil {
			t.Fatal(err)
		}
		if f.Type == protocol.TypeData {
			out.Write(f.Data)
			continue
		}
		if strings.Contains(string(f.Control), `"proc.exit"`) {
			break
		}
	}
	text := out.String()
	t.Logf("inside:\n%s", text)
	for _, want := range []string{
		"2001\n", "0 " + os.Getenv("TP_SANDBOX_EXPECT_ROOT_UID"), "pid1=tp-guest", "work=ok", "space=ok",
		"shared from the host", "docs=readonly", "userns=refused", "space-vmtest", "link/ether 5a:94:ef:e4:0c:ee",
		"NoNewPrivs:\t1",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q", want)
		}
	}
	if realNet != "" && !strings.Contains(text, "dns=ok") {
		t.Error("the container should resolve names through gvproxy")
	}
	if os.Getenv("TP_SANDBOX_EXPECT_LIMITS") == "1" && !strings.Contains(text, "memory.max=536870912") {
		t.Error("the container's memory limit should be its 512 MiB")
	}
	if b, err := os.ReadFile(filepath.Join(dirs["folder"], "note.txt")); err != nil || string(b) != "note\n" {
		t.Errorf("the space folder is the host's folder: %q %v", b, err)
	}

	// A server that starts again takes the container over: it listens on a new socket at the same path, and the
	// agent, whose connection ended, must reach that one.
	_ = conn.Close()
	_ = ln.Close()
	_ = os.Remove(guestSock)
	ln, err = net.Listen("unix", guestSock)
	if err != nil {
		t.Fatal(err)
	}
	go func() { c, err := ln.Accept(); got <- accepted{c, err} }()
	select {
	case a := <-got:
		if a.err != nil {
			t.Fatal(a.err)
		}
		conn = protocol.NewConn(a.c)
	case <-time.After(time.Minute):
		t.Fatalf("the agent never dialled the new socket:\n%s", console())
	}
	if f, err := conn.Read(); err != nil || !strings.Contains(string(f.Control), "vmtest-token") {
		t.Fatalf("the agent's first frame after the restart should present the token: %s %v", f.Control, err)
	}
	if err := conn.SendControl(protocol.Res{T: "res", ID: 0, Result: map[string]bool{"ok": true}}); err != nil {
		t.Fatal(err)
	}
	if hello := call("system.hello", map[string]any{}); !strings.Contains(string(hello), `"mode":"container"`) {
		t.Errorf("hello after the restart: %s", hello)
	}

	call("system.shutdown", map[string]any{"graceSeconds": 1})
	select {
	case <-ended:
	case <-time.After(30 * time.Second):
		_ = cmd.Process.Kill()
		t.Error("the container didn't end after a shutdown")
	}
	if code, err := runOp("remove", dirs["data"]); err != nil || code != 0 {
		t.Errorf("removing the data folder: %d %v", code, err)
	}
	if _, err := os.Stat(dirs["data"]); !os.IsNotExist(err) {
		t.Error("the data folder is still there")
	}
}
