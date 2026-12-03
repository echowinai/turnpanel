// Command turnpanel-sandbox runs one container space, rootless, for the server on Linux
// (docs/specs/space-runtime.md section 9). The server supervises it as it does turnpanel-vmm.
//
// Usage:
//
//	turnpanel-sandbox <config.json>           run the container; returns when it ends
//	turnpanel-sandbox --check <config.json>   validate the config and the shares, start nothing
//	turnpanel-sandbox --probe                 report whether this machine can run containers
//	turnpanel-sandbox unpack <image> <folder> unpack a base image for containers
//	turnpanel-sandbox remove <folder>         delete a folder owned by the container's ids
//	turnpanel-sandbox usage <folder>          print the bytes a folder uses
//	turnpanel-sandbox userns [--bind <source>:<target>]... [--chdir <dir>] -- <program> [args...]
//	                                          run a program as root of the service account's user namespace
//	                                          (backups' restic, backups.md section 2); its exit status is returned
//	turnpanel-sandbox release-cgroups         turn the service cgroup's controllers off, so systemd can restart it
//	turnpanel-sandbox cleanup <space id>     end remaining container processes and remove its cgroup
//	turnpanel-sandbox relimit <config.json>   give a container that outlived the server its limits back
//
// Exit codes: 0 the container ended cleanly, 2 bad usage or configuration, 3 a share was refused,
// otherwise the guest agent's status or 1. The boot token comes from TP_VMM_GUEST_TOKEN.
package main

import (
	"os"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/sandbox"
)

func main() {
	os.Exit(sandbox.Main(os.Args[1:]))
}
