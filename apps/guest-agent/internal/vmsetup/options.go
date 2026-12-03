// Package vmsetup brings a space VM up: the disks, /space and the granted
// folders, the network, the egress rules and the service users (base-image.md
// section 2, vm-networking.md sections 1 and 3, space-runtime.md section 5).
//
// What to do is decided by plain functions in this file and in rules.go and
// envfile.go so it can be tested on any machine; only linux.go touches the
// system.
package vmsetup

import (
	"fmt"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

// Environment variables the host sets for the agent in VM mode. None of them
// is secret; the boot token is separate (agent.EnvToken).
const (
	EnvShares       = "TP_GUEST_SHARES"        // "docs=ro,notes=rw": granted folders, tag and mount name are the same
	EnvPolicy       = "TP_GUEST_POLICY"        // open (default), allowlist or offline
	EnvGatewayHost  = "TP_GUEST_HOST_ADDR"     // the host as gvproxy shows it, default 192.168.127.254
	EnvEgressPort   = "TP_GUEST_EGRESS_PORT"   // host port of the egress proxy; empty means there is none yet
	EnvInternalPort = "TP_GUEST_INTERNAL_PORT" // host port of the internal listener for turnpanel.internal
	EnvGuestAddr    = "TP_GUEST_NET_ADDR"      // default 192.168.127.2/24
	EnvGuestGateway = "TP_GUEST_NET_GATEWAY"   // default 192.168.127.1, also the DNS server
	EnvHostname     = "TP_GUEST_HOSTNAME"
	EnvDataDevice   = "TP_GUEST_DATA_DEVICE" // default /dev/vdb
)

type Policy string

const (
	PolicyOpen      Policy = "open"
	PolicyAllowList Policy = "allowlist"
	PolicyOffline   Policy = "offline"
)

// Share is a granted host folder, shared as a virtio-fs tag and mounted at /mnt/<Name>.
type Share struct {
	Name     string
	ReadOnly bool
}

// Options is everything the host decides about the VM's disks and network.
type Options struct {
	ImageVersion string
	Hostname     string
	DataDevice   string
	Shares       []Share
	Policy       Policy
	// HostAddr is how the guest reaches the host's loopback through gvproxy.
	HostAddr netip.Addr
	// EgressPort is the host port of the egress proxy; 0 means it does not exist yet.
	EgressPort int
	// InternalPort is the host port of the internal listener; 0 means none.
	InternalPort int
	GuestAddr    netip.Prefix
	Gateway      netip.Addr
	// Container is a container from turnpanel-sandbox (space-runtime.md section 9): it already mounted the data
	// folder at /data, /space, the granted folders and /dev, and overlays need the user.* xattrs of a user namespace.
	Container bool
}

var shareName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`)

// ParseOptions reads the options from the environment. get returns "" for unset names.
func ParseOptions(get func(string) string, imageVersion string) (Options, error) {
	o := Options{
		ImageVersion: imageVersion,
		Hostname:     orDefault(get(EnvHostname), "space"),
		DataDevice:   orDefault(get(EnvDataDevice), "/dev/vdb"),
		Policy:       Policy(orDefault(get(EnvPolicy), string(PolicyOpen))),
	}
	switch o.Policy {
	case PolicyOpen, PolicyAllowList, PolicyOffline:
	default:
		return o, fmt.Errorf("%s=%q: use open, allowlist or offline", EnvPolicy, o.Policy)
	}
	var err error
	if o.HostAddr, err = netip.ParseAddr(orDefault(get(EnvGatewayHost), "192.168.127.254")); err != nil {
		return o, fmt.Errorf("%s: %w", EnvGatewayHost, err)
	}
	if o.GuestAddr, err = netip.ParsePrefix(orDefault(get(EnvGuestAddr), "192.168.127.2/24")); err != nil {
		return o, fmt.Errorf("%s: %w", EnvGuestAddr, err)
	}
	if o.Gateway, err = netip.ParseAddr(orDefault(get(EnvGuestGateway), "192.168.127.1")); err != nil {
		return o, fmt.Errorf("%s: %w", EnvGuestGateway, err)
	}
	for _, v := range []struct {
		env string
		dst *int
	}{{EnvEgressPort, &o.EgressPort}, {EnvInternalPort, &o.InternalPort}} {
		if s := get(v.env); s != "" {
			n, err := strconv.Atoi(s)
			if err != nil || n < 1 || n > 65535 {
				return o, fmt.Errorf("%s=%q is not a port number", v.env, s)
			}
			*v.dst = n
		}
	}
	if s := get(EnvShares); s != "" {
		seen := map[string]bool{}
		for _, item := range strings.Split(s, ",") {
			name, mode, ok := strings.Cut(item, "=")
			if !ok || (mode != "ro" && mode != "rw") || !shareName.MatchString(name) {
				return o, fmt.Errorf("%s: %q is not name=ro or name=rw with a plain name", EnvShares, item)
			}
			if seen[name] || name == "space" {
				return o, fmt.Errorf("%s: the share name %q is used twice or reserved", EnvShares, name)
			}
			seen[name] = true
			o.Shares = append(o.Shares, Share{Name: name, ReadOnly: mode == "ro"})
		}
	}
	return o, nil
}

func orDefault(v, d string) string {
	if v == "" {
		return d
	}
	return v
}

// DataDiskAction is what to do with the data disk before mounting it.
type DataDiskAction int

const (
	DataDiskMount   DataDiskAction = iota // it holds an ext4 file system
	DataDiskFormat                        // it is blank: make a file system
	DataDiskUnknown                       // it holds something else: do not touch it
)

// DecideDataDisk looks at the start of the disk (at least 128 KiB if the
// disk is that big). The ext4 superblock starts at byte 1024 and its magic
// number 0xEF53 is at byte 56 of it. A disk is formatted only when every
// byte read is zero, so a disk with other contents is never overwritten.
func DecideDataDisk(head []byte) DataDiskAction {
	if len(head) >= 1082 && head[1080] == 0x53 && head[1081] == 0xEF {
		return DataDiskMount
	}
	for _, b := range head {
		if b != 0 {
			return DataDiskUnknown
		}
	}
	return DataDiskFormat
}

// Overlays lists the directories of the base image that get a writable upper
// layer on the data disk (base-image.md section 2). Packages a space installs
// land there, and the layer is thrown away when the base image changes.
var Overlays = []string{"etc", "usr", "var", "lib", "bin", "sbin", "root"}

// FormatBlocks is how many 4 KiB blocks to make the file system when the disk has `deviceBlocks`.
// mke2fs zeroes the last 64 KiB of a device to clear old RAID metadata, and libkrun on macOS turns
// that into a cut of the disk image file, so the file system would be larger than the disk at the
// next boot. Leaving 1 MiB unused at the end keeps the wipe inside the disk; the first resize2fs
// (every boot runs it) then grows the file system to the full size.
func FormatBlocks(deviceBlocks uint64) uint64 {
	const slack = 256 // 1 MiB
	if deviceBlocks <= 4*slack {
		return deviceBlocks
	}
	return deviceBlocks - slack
}
