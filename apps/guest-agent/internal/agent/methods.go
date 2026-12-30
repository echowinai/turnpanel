package agent

import (
	"encoding/json"
	"net"
	"os"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/browser"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/freeze"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/fs"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/proc"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/system"
)

func decode(raw json.RawMessage, v any) error {
	if len(raw) == 0 {
		raw = []byte("{}")
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return protocol.Errf(protocol.CodeInvalidInput, "the request parameters are not valid: %v", err)
	}
	return nil
}

func (a *Agent) capabilities() []string {
	caps := []string{"system.metrics", "users", "proc", "fs", "fs.secret", "fs.pack", "fs.move", "ports", "ports.probe", "proc.killGroup"}
	if a.cfg.Mode != ModeHost {
		caps = append(caps, "env.apply")
	}
	if a.cfg.Mode == ModeContainer {
		caps = append(caps, "env.packages", "desktop.importProfile")
	}
	if a.browser != nil && a.browser.Available() {
		caps = append(caps, "browser")
	}
	if a.freezer != nil {
		caps = append(caps, "fs.freeze")
	}
	return caps
}

// Report actual filesystem work, never an unconditional heartbeat. A delayed event
// can only extend its own request. Most pieces complete before the first tick.
func (s *session) watchProgress(id uint64, read func() uint64) func() {
	done := make(chan struct{})
	last := read()
	go func() {
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				if count := read(); count > last {
					last = count
					if s.conn.SendEvent("fs.progress", map[string]any{"id": id, "count": count}) != nil {
						return
					}
				}
			}
		}
	}()
	return func() { close(done) }
}

func (a *Agent) dispatch(s *session, method string, raw json.RawMessage, idReq uint64) (reply, error) {
	switch method {
	case "system.hello":
		image := a.cfg.ImageVersion
		if image == "" {
			image = "unknown"
		}
		return reply{result: map[string]any{
			"agentVersion": system.AgentVersion, "protocol": protocol.Version,
			"imageVersion": image, "mode": string(a.cfg.Mode), "capabilities": a.capabilities(),
		}}, nil

	case "system.status":
		return reply{result: a.sampler.Status()}, nil

	case "system.shutdown":
		var p struct {
			GraceSeconds float64 `json:"graceSeconds"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{result: struct{}{}, after: func() {
			a.procs.Terminate(time.Duration(p.GraceSeconds * float64(time.Second)))
			a.secrets.RemoveAll()
			if a.freezer != nil {
				a.freezer.ThawAll()
			}
			s.conn.Close()
			if a.poweroff != nil {
				a.poweroff()
			}
			a.stop()
		}}, nil

	case "system.clock":
		var p struct {
			Now string `json:"now"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		t, err := time.Parse(time.RFC3339Nano, p.Now)
		if err != nil {
			return reply{}, protocol.Errf(protocol.CodeInvalidInput, "now must be an RFC 3339 time such as 2026-01-02T03:04:05Z.")
		}
		// A container shares the host's clock and may not set it (space-runtime.md section 9.3).
		if a.cfg.Mode == ModeHost || a.cfg.Mode == ModeContainer {
			return reply{result: map[string]any{"applied": false}}, nil
		}
		applied, err := system.SetClock(t)
		return reply{result: map[string]any{"applied": applied}}, err

	case "users.ensure":
		var p struct {
			User        string `json:"user"`
			UID         uint32 `json:"uid"`
			DisplayName string `json:"displayName"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.users.Ensure(p.User, p.UID, p.DisplayName)

	case "users.remove":
		var p struct {
			User     string `json:"user"`
			KeepHome bool   `json:"keepHome"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.users.Remove(p.User, p.KeepHome)

	case "proc.start":
		var p proc.StartParams
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return a.startProc(s, p)

	case "proc.input":
		var p struct {
			ProcID string `json:"procId"`
			Bytes  []byte `json:"bytes"`
			EOF    bool   `json:"eof"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.procs.Input(p.ProcID, p.Bytes, p.EOF)

	case "proc.resize":
		var p struct {
			ProcID string `json:"procId"`
			Cols   uint16 `json:"cols"`
			Rows   uint16 `json:"rows"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.procs.Resize(p.ProcID, p.Cols, p.Rows)

	case "proc.signal":
		var p struct {
			ProcID string `json:"procId"`
			Signal string `json:"signal"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.procs.Signal(p.ProcID, p.Signal)

	case "proc.list":
		return reply{result: a.procs.List()}, nil

	case "proc.attach":
		var p struct {
			ProcID         string `json:"procId"`
			AfterSeq       uint64 `json:"afterSeq"`
			AfterStderrSeq uint64 `json:"afterStderrSeq"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		info, err := a.procs.Describe(p.ProcID)
		if err != nil {
			return reply{}, err
		}
		return reply{result: info, after: func() { _, _ = a.procs.Attach(p.ProcID, s.conn, p.AfterSeq, p.AfterStderrSeq) }}, nil

	case "fs.list":
		var p struct{ User, Path string }
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		entries, err := a.files.List(p.User, p.Path)
		return reply{result: entries}, err

	case "fs.publish":
		var p struct {
			User, From, To string
			Exclusive      bool
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.files.Publish(p.User, p.From, p.To, p.Exclusive)

	case "fs.free":
		var p struct{ User, Path string }
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		free, err := a.files.Free(p.User, p.Path)
		return reply{result: map[string]any{"free": free}}, err

	case "fs.stat":
		var p struct {
			User, Path string
			Follow     bool
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		e, err := a.files.Stat(p.User, p.Path, p.Follow)
		return reply{result: e}, err

	case "fs.read":
		var p struct {
			User   string `json:"user"`
			Path   string `json:"path"`
			Offset int64  `json:"offset"`
			Length int    `json:"length"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		data, eof, err := a.files.Read(p.User, p.Path, p.Offset, p.Length)
		return reply{result: map[string]any{"bytes": data, "eof": eof}}, err

	case "fs.write":
		var p struct {
			User      string      `json:"user"`
			Path      string      `json:"path"`
			Bytes     []byte      `json:"bytes"`
			Mode      os.FileMode `json:"mode"`
			Offset    int64       `json:"offset"`
			Append    bool        `json:"append"`
			MakeDirs  bool        `json:"makeDirs"`
			Exclusive bool        `json:"exclusive"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		// The first chunk of a file replaces it; later chunks (offset > 0 or
		// append) extend it.
		return reply{}, a.files.Write(p.User, p.Path, p.Bytes, fs.WriteOptions{
			Mode: p.Mode, Offset: p.Offset, Append: p.Append, MakeDirs: p.MakeDirs,
			Truncate: p.Offset == 0 && !p.Append, Exclusive: p.Exclusive,
		})

	case "fs.delete":
		var p struct {
			User      string `json:"user"`
			Path      string `json:"path"`
			Recursive bool   `json:"recursive"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.files.Delete(p.User, p.Path, p.Recursive)

	case "fs.mkdir":
		var p struct {
			User string `json:"user"`
			Path string `json:"path"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.files.Mkdir(p.User, p.Path)

	case "fs.copy":
		var p struct {
			User string `json:"user"`
			From string `json:"from"`
			To   string `json:"to"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.files.Copy(p.User, p.From, p.To)

	case "fs.rename":
		var p struct {
			User string `json:"user"`
			From string `json:"from"`
			To   string `json:"to"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.files.Rename(p.User, p.From, p.To)

	case "fs.writeSecret":
		var p struct {
			User       string      `json:"user"`
			Path       string      `json:"path"`
			Bytes      []byte      `json:"bytes"`
			Mode       os.FileMode `json:"mode"`
			RemoveWith struct {
				JobID string `json:"jobId"`
			} `json:"removeWith"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{}, a.secrets.Write(fs.SecretRequest{
			User: p.User, Path: p.Path, Bytes: p.Bytes, Mode: p.Mode, JobID: p.RemoveWith.JobID,
		})

	case "fs.pack":
		var p struct {
			Root                string   `json:"root"`
			Exclude             []string `json:"exclude"`
			LeaveOutRebuildable bool     `json:"leaveOutRebuildable"`
			Measure             bool     `json:"measure"`
			PackID              string   `json:"packId"`
			Cancel              bool     `json:"cancel"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		o := fs.PackOptions{Exclude: p.Exclude, LeaveOutRebuildable: p.LeaveOutRebuildable}
		switch {
		case p.PackID != "" && p.Cancel:
			return reply{}, a.transfers.Cancel(p.PackID)
		case p.PackID != "":
			defer s.watchProgress(idReq, func() uint64 { return a.transfers.Progress(p.PackID) })()
			data, eof, err := a.transfers.NextPiece(p.PackID)
			return reply{result: map[string]any{"bytes": data, "eof": eof}}, err
		case p.Measure:
			var count atomic.Uint64
			o.Step = func() error { count.Add(1); return nil }
			defer s.watchProgress(idReq, count.Load)()
			m, err := a.transfers.MeasurePack(p.Root, o)
			return reply{result: m}, err
		}
		id, err := a.transfers.StartPack(p.Root, o)
		return reply{result: map[string]any{"packId": id}}, err

	case "fs.unpack":
		var p struct {
			Root     string `json:"root"`
			UnpackID string `json:"unpackId"`
			Bytes    []byte `json:"bytes"`
			EOF      bool   `json:"eof"`
			Cancel   bool   `json:"cancel"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		switch {
		case p.UnpackID != "" && p.Cancel:
			return reply{}, a.transfers.Cancel(p.UnpackID)
		case p.UnpackID != "":
			defer s.watchProgress(idReq, func() uint64 { return a.transfers.Progress(p.UnpackID) })()
			counts, err := a.transfers.Feed(p.UnpackID, p.Bytes, p.EOF)
			if counts != nil {
				return reply{result: counts}, err
			}
			return reply{}, err
		}
		id, err := a.transfers.StartUnpack(p.Root)
		return reply{result: map[string]any{"unpackId": id}}, err

	case "fs.exists":
		var p struct {
			Path string `json:"path"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		exists, err := a.rootFiles.Exists(p.Path)
		return reply{result: map[string]any{"exists": exists}}, err

	case "fs.move":
		var p struct {
			From string `json:"from"`
			To   string `json:"to"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{result: struct{}{}}, a.rootFiles.Move(p.From, p.To)

	case "fs.remove":
		var p struct {
			Path string `json:"path"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		return reply{result: struct{}{}}, a.rootFiles.Remove(p.Path)

	case "ports.probe":
		var p struct {
			Port int `json:"port"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		if p.Port < 1 || p.Port > 65535 {
			return reply{}, protocol.Errf(protocol.CodeInvalidInput, "use a port from 1 to 65535")
		}
		// Probe exactly the guest interface gvproxy reaches, never an arbitrary destination or the host gateway.
		host := "127.0.0.1"
		if a.cfg.Mode != ModeHost {
			host = a.cfg.VM.GuestAddr.Addr().String()
		}
		conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(p.Port)), 1500*time.Millisecond)
		if err == nil {
			conn.Close()
		}
		return reply{result: map[string]any{"reachable": err == nil}}, nil

	case "ports.list":
		ps, err := a.ports.List()
		return reply{result: ps}, err

	case "desktop.importProfile":
		if a.cfg.Mode != ModeContainer {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented, "profile import requires a container")
		}
		var p struct {
			User string `json:"user"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		status, err := importProfile(p.User)
		if err != nil {
			return reply{}, protocol.Errf(protocol.CodeInternal, "could not import the browser profile: %v", err)
		}
		return reply{result: status}, nil
	case "env.packages":
		var p packageRequest
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		result, err := a.packages(p)
		return reply{result: result}, err

	case "env.apply":
		var p struct {
			Packages []string `json:"packages"`
			// FromFile reads /space/space.env.toml and installs its packages too.
			FromFile bool `json:"fromFile"`
			// RunSetup runs the file's setup script as root after the packages. Only the
			// server asks for it, after a space admin approved the script (base-image.md section 4).
			RunSetup bool `json:"runSetup"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		if a.cfg.Mode == ModeHost {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented,
				"env.apply installs Alpine packages and only works inside a space VM.")
		}
		argv, err := a.environmentCommand(p.Packages, p.FromFile, p.RunSetup)
		if err != nil {
			return reply{}, err
		}
		return a.startProc(s, proc.StartParams{Root: true, Argv: argv, Cwd: "/", Label: "env.apply"})

	case "harness.install":
		var p harnessInstallParams
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		if a.cfg.Mode == ModeHost {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented,
				"harness.install writes to /opt/harnesses and only works inside a space VM.")
		}
		argv, env, err := harnessInstallCommand(p)
		if err != nil {
			return reply{}, err
		}
		return a.startProc(s, proc.StartParams{Root: true, Argv: argv, Cwd: "/", Env: env, Label: "harness." + p.Kind + " " + p.ID})

	case "browser.start":
		if a.browser == nil {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented,
				"the agent browser runs inside a space VM; this agent runs on the host, where the server drives Chromium itself.")
		}
		var p struct {
			// Proxy is the egress proxy's host:port, passed to Chromium.
			Proxy string `json:"proxy"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		started, err := a.browser.Start(s.conn, p.Proxy)
		return reply{result: started}, err

	case "browser.stop":
		if a.browser == nil {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented, "there is no agent browser on this agent.")
		}
		a.browser.Stop()
		return reply{}, nil

	case "browser.video":
		if a.browser == nil {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented, "there is no agent browser on this agent.")
		}
		var p browser.VideoParams
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		stream, err := a.browser.Video(p)
		return reply{result: map[string]any{"videoStream": stream}}, err

	case "fs.sync":
		// Everywhere: in a container or on the host it flushes the host's own file systems, which is harmless.
		if a.freezer != nil {
			a.freezer.Sync()
		} else {
			freeze.System{}.Sync()
		}
		return reply{result: struct{}{}}, nil

	case "fs.freeze":
		if a.freezer == nil {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented, "fs.freeze is only offered in a VM, whose file systems are its own.")
		}
		var p struct {
			Path    string `json:"path"`
			Seconds int    `json:"seconds"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		if p.Path == "" {
			p.Path = "/data"
		}
		if p.Seconds == 0 {
			p.Seconds = 20
		}
		until, err := a.freezer.Freeze(p.Path, p.Seconds)
		if err != nil {
			return reply{}, protocol.Errf(protocol.CodeInvalidInput, "%v", err)
		}
		return reply{result: map[string]any{"frozen": true, "until": until.UTC().Format(time.RFC3339Nano)}}, nil

	case "fs.thaw":
		if a.freezer == nil {
			return reply{}, protocol.Errf(protocol.CodeNotImplemented, "fs.thaw is only offered in a VM.")
		}
		var p struct {
			Path string `json:"path"`
		}
		if err := decode(raw, &p); err != nil {
			return reply{}, err
		}
		if p.Path == "" {
			p.Path = "/data"
		}
		if err := a.freezer.Thaw(p.Path); err != nil {
			return reply{}, protocol.Errf(protocol.CodeInternal, "thawing %s: %v", p.Path, err)
		}
		return reply{result: struct{}{}}, nil
	}
	return reply{}, protocol.Errf(protocol.CodeNotImplemented, "unknown method %q.", method)
}

func (a *Agent) startProc(s *session, p proc.StartParams) (reply, error) {
	pr, err := a.procs.Start(p)
	if err != nil {
		return reply{}, err
	}
	info, _ := a.procs.Describe(pr.ID())
	return reply{result: info, after: func() { _, _ = a.procs.Attach(info.ProcID, s.conn) }}, nil
}
