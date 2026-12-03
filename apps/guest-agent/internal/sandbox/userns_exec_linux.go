//go:build linux

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
)

// RunUserns is `turnpanel-sandbox userns ... -- <program>`: the program runs as root of the service account's
// user namespace (the one `remove` enters), in a mount namespace of its own holding the spec's binds. Its
// environment, standard input and output are this process's; signals that stop it are passed on, and its exit
// status is returned as this program's.
func RunUserns(spec UsernsSpec, argv []string) (int, error) {
	args := append([]string{"op", "userns", spec.encode()}, argv...)
	cmd, err := spawnWith("op", syscall.CLONE_NEWNS, args, cleanEnv(os.Environ()), nil, os.Stdin, os.Stdout, os.Stderr, nil)
	if err != nil {
		return 1, err
	}
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	done := make(chan struct{})
	go func() {
		for {
			select {
			case s := <-signals:
				_ = cmd.Process.Signal(s)
			case <-done:
				return
			}
		}
	}()
	err = cmd.Wait()
	close(done)
	signal.Stop(signals)
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			if ws, ok := exit.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
				return 128 + int(ws.Signal()), nil
			}
			return exit.ExitCode(), nil
		}
		return 1, err
	}
	return 0, nil
}

// usernsStage is the namespaced side: make the binds, change folder, become the program.
func usernsStage(args []string) int {
	if len(args) < 2 {
		return 2
	}
	spec, err := decodeUserns(args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, "turnpanel-sandbox userns:", err)
		return 2
	}
	if len(spec.Binds) > 0 {
		// Nothing mounted here may reach the host's namespace.
		if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
			fmt.Fprintln(os.Stderr, "turnpanel-sandbox userns: making the mounts private:", err)
			return 1
		}
	}
	for _, b := range spec.Binds {
		if err := bindInto(b); err != nil {
			fmt.Fprintf(os.Stderr, "turnpanel-sandbox userns: binding %s at %s: %v\n", b.Source, b.Target, err)
			return 1
		}
	}
	if spec.Dir != "" {
		if err := os.Chdir(spec.Dir); err != nil {
			fmt.Fprintln(os.Stderr, "turnpanel-sandbox userns:", err)
			return 1
		}
	}
	argv := args[1:]
	path := argv[0]
	if !strings.Contains(path, "/") {
		found, err := exec.LookPath(path)
		if err != nil {
			fmt.Fprintln(os.Stderr, "turnpanel-sandbox userns:", err)
			return 127
		}
		path = found
	}
	err = syscall.Exec(path, argv, cleanEnv(os.Environ()))
	fmt.Fprintf(os.Stderr, "turnpanel-sandbox userns: starting %s: %v\n", path, err)
	return 127
}

// bindInto makes the mount point (a folder for a folder, an empty file for anything else) and bind-mounts the
// source there, with everything mounted below it.
func bindInto(b Bind) error {
	st, err := os.Stat(b.Source)
	if err != nil {
		return err
	}
	if st.IsDir() {
		if err := os.MkdirAll(b.Target, 0o700); err != nil {
			return err
		}
	} else {
		if err := os.MkdirAll(filepath.Dir(b.Target), 0o700); err != nil {
			return err
		}
		f, err := os.OpenFile(b.Target, os.O_CREATE|os.O_RDONLY, 0o600)
		if err != nil {
			return err
		}
		f.Close()
	}
	return syscall.Mount(b.Source, b.Target, "", syscall.MS_BIND|syscall.MS_REC, "")
}

// cleanEnv drops this helper's own stage variables, so the program never takes itself for a stage.
func cleanEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if strings.HasPrefix(kv, stageVar+"=") || strings.HasPrefix(kv, mappedVar+"=") {
			continue
		}
		out = append(out, kv)
	}
	return out
}
