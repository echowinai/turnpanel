package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime/debug"
	"sync"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/ports"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }

// reply is a handler's result. After runs once the response has been written,
// for work that sends data the host can only understand after the response
// (process output carries a stream id the response announces).
type reply struct {
	result any
	after  func()
}

type session struct {
	a    *Agent
	conn *protocol.Conn
	wg   sync.WaitGroup
}

// serve runs one connection until it drops, then detaches processes from it
// (they keep running and buffering).
func (a *Agent) serve(ctx context.Context, conn *protocol.Conn) {
	s := &session{a: a, conn: conn}
	loopCtx, cancel := context.WithCancel(ctx)

	go func() { <-loopCtx.Done(); conn.Close() }()
	s.background(loopCtx)

	err := s.readLoop()
	if err != nil {
		a.log.Printf("connection ended: %v", err)
	}
	cancel()
	conn.Close()
	a.procs.Detach(conn)
	if a.browser != nil {
		a.browser.Detach(conn)
	}
	s.wg.Wait()
}

// background starts the periodic pushes: metrics and port changes.
func (s *session) background(ctx context.Context) {
	s.wg.Add(2)
	go func() {
		defer s.wg.Done()
		t := time.NewTicker(s.a.metricsEvery)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				// A write that fails means the host is gone even if no read has failed yet (a vsock
				// can stay open with no one on the other end). Closing ends readLoop, and the agent
				// dials again instead of waiting on a dead connection.
				if err := s.conn.SendEvent("system.metrics", s.a.sampler.Status()); err != nil {
					s.a.log.Printf("sending metrics failed, dropping the connection: %v", err)
					s.conn.Close()
					return
				}
			}
		}
	}()
	w := &ports.Watcher{Lister: s.a.ports, Interval: s.a.portsEvery, OnChange: func(p []ports.Port) {
		_ = s.conn.SendEvent("ports.changed", map[string]any{"ports": p})
	}}
	go func() {
		defer s.wg.Done()
		w.Poll() // tell the host what is listening right now
		w.Start()
		<-ctx.Done()
		w.Stop()
	}()
}

func (s *session) readLoop() error {
	for {
		f, err := s.conn.Read()
		if err != nil {
			return err
		}
		if f.Type != protocol.TypeControl {
			// The only data frames the host sends are DevTools messages for the browser's stream;
			// process input is a request.
			if s.a.browser != nil {
				s.a.browser.Write(f.Stream, f.Data)
			}
			continue
		}
		kind, err := protocol.Kind(f.Control)
		if err != nil {
			return fmt.Errorf("bad control frame: %w", err)
		}
		switch kind {
		case "ack":
			var ack protocol.Ack
			if json.Unmarshal(f.Control, &ack) == nil {
				s.a.procs.Ack(ack.Stream, ack.Seq)
			}
		case "req":
			var req protocol.Req
			if err := json.Unmarshal(f.Control, &req); err != nil {
				return fmt.Errorf("bad request: %w", err)
			}
			// Input and resize are handled in order on the read loop so that
			// keystrokes cannot be reordered; everything else may take a while.
			if req.Method == "proc.input" || req.Method == "proc.resize" {
				s.handle(req)
			} else {
				go s.handle(req)
			}
		}
	}
}

func (s *session) handle(req protocol.Req) {
	var rep reply
	var err error
	func() {
		defer func() {
			if r := recover(); r != nil {
				s.a.log.Printf("panic in %s: %v\n%s", req.Method, r, debug.Stack())
				err = protocol.Errf(protocol.CodeInternal, "the guest agent hit an unexpected error in %s.", req.Method)
			}
		}()
		rep, err = s.a.dispatch(s, req.Method, req.Params, req.ID)
	}()
	res := protocol.Res{T: "res", ID: req.ID}
	if err != nil {
		if pe, ok := err.(*protocol.Error); ok {
			res.Error = pe
		} else {
			s.a.log.Printf("%s: %v", req.Method, err)
			res.Error = &protocol.Error{Code: protocol.CodeInternal, Message: "the operation failed: " + err.Error()}
		}
	} else {
		res.Result = rep.result
		if res.Result == nil {
			res.Result = struct{}{}
		}
	}
	_ = s.conn.SendControl(res)
	if rep.after != nil && err == nil {
		rep.after()
	}
}
