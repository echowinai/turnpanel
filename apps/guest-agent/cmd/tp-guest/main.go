// Command tp-guest is TurnPanel's guest agent: the one process the host talks
// to inside a space (docs/specs/guest-agent.md).
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"runtime"
	"syscall"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/agent"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/system"
)

type osEnv struct{}

func (osEnv) Get(k string) string { return os.Getenv(k) }
func (osEnv) Unset(k string)      { _ = os.Unsetenv(k) }

func main() {
	mode := flag.String("mode", "", "vm, container or host (default: vm on Linux, host elsewhere; TP_GUEST_MODE also works)")
	version := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *version {
		fmt.Println(system.AgentVersion)
		return
	}

	defaultMode := "host"
	if runtime.GOOS == "linux" {
		defaultMode = "vm"
	}
	// The token is read and removed from the environment here, before anything
	// else starts, so no child process can ever see it.
	cfg, err := agent.LoadConfig(osEnv{}, *mode, defaultMode)
	if err != nil {
		fmt.Fprintln(os.Stderr, "tp-guest:", err)
		os.Exit(2)
	}
	// The VM console (stderr) is captured into the node's logs per space.
	logger := log.New(os.Stderr, "tp-guest: ", log.LstdFlags)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	a, err := agent.New(cfg, logger)
	if err != nil {
		logger.Fatal(err)
	}
	if err := a.Run(ctx); err != nil {
		logger.Print(err)
		os.Exit(1)
	}
}
