//go:build windows

package proc

import (
	"os"
	"os/exec"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// On Windows (host mode only) processes use pipes and can only be killed;
// there are no POSIX signals or ptys.
func spawn(r spawnRequest) (*spawned, error) {
	if r.pty != nil {
		return nil, protocol.Errf(protocol.CodeNotImplemented, "terminals are not available on Windows yet. Start the program without a terminal.")
	}
	cmd := exec.Command(r.argv[0], r.argv[1:]...)
	cmd.Dir, cmd.Env = r.dir, r.env
	outR, outW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	inR, inW, err := os.Pipe()
	if err != nil {
		outR.Close()
		outW.Close()
		return nil, err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = inR, outW, errW
	if err := cmd.Start(); err != nil {
		for _, f := range []*os.File{outR, outW, errR, errW, inR, inW} {
			f.Close()
		}
		return nil, protocol.Errf(protocol.CodeInvalidInput, "could not start %q: %v", r.argv[0], err)
	}
	outW.Close()
	errW.Close()
	inR.Close()
	return &spawned{
		pid: cmd.Process.Pid, out: outR, err: errR, in: inW,
		wait: func() (*int, *string) {
			state, err := cmd.Process.Wait()
			if err != nil {
				return nil, nil
			}
			c := state.ExitCode()
			return &c, nil
		},
		signal: func(name string) error {
			switch name {
			case "KILL", "SIGKILL", "TERM", "SIGTERM", "INT", "SIGINT":
				return cmd.Process.Kill()
			}
			return protocol.Errf(protocol.CodeNotImplemented, "signal %q is not available on Windows. Use SIGTERM or SIGKILL.", name)
		},
		resize: func(uint16, uint16) error { return protocol.Errf(protocol.CodeNotImplemented, "no terminal") },
	}, nil
}
