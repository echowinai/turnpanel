package vmsetup

import (
	"fmt"
	"strings"
)

// Names inside the VM (vm-networking.md section 2). They resolve through
// /etc/hosts, which is written at every boot, so the VM needs no resolver
// for them.
var InternalNames = []string{"turnpanel.internal", "proxy.turnpanel.internal", "models.turnpanel.internal"}

// ProxyPort is the port programs use for `proxy.turnpanel.internal`.
const ProxyPort = 3128

// HostsFile is the /etc/hosts the VM boots with.
func (o Options) HostsFile() string {
	var b strings.Builder
	b.WriteString("127.0.0.1 localhost " + o.Hostname + "\n::1 localhost\n")
	fmt.Fprintf(&b, "%s %s\n", o.HostAddr, strings.Join(InternalNames, " "))
	return b.String()
}

// ResolvConf points the VM at gvproxy's resolver.
func (o Options) ResolvConf() string { return fmt.Sprintf("nameserver %s\n", o.Gateway) }

// privateRanges are never reachable by members: a space must not become a way
// into the office network or the cloud account (vm-networking.md section 3).
// The host gateway and DNS addresses are allowed by rules placed before the drop.
var privateRanges = []string{
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
	"172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
}

// Ruleset returns the nftables rules the agent loads at boot. Members are not
// root, so they cannot change it. Root (the agent, and apk during env.apply)
// is not restricted.
//
//   - Outbound TCP 80 and 443 from members is redirected to the egress proxy on
//     the host. The proxy tunnels TLS by its server name and enforces the
//     allow-list policy. If there is no proxy yet, those ports are dropped so
//     nothing leaves unlogged.
//   - `turnpanel.internal` on port 80 is redirected to the host's internal listener.
//   - Everything else outbound is allowed for the open policy, except private
//     and special ranges; the other policies allow only the internal names and DNS.
//   - IPv6 is dropped: gvproxy gives the VM no IPv6 route.
func (o Options) Ruleset() string {
	host := o.HostAddr.String()
	gw := o.Gateway.String()
	var b strings.Builder
	line := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }

	line("flush ruleset")
	line("table ip tp_nat {")
	line("  chain output {")
	line("    type nat hook output priority -100; policy accept;")
	line("    meta skuid 0 return")
	line("    ip daddr 127.0.0.0/8 return")
	if o.InternalPort != 0 {
		line("    ip daddr %s tcp dport 80 dnat to %s:%d", host, host, o.InternalPort)
	}
	if o.EgressPort != 0 {
		line("    ip daddr %s tcp dport %d dnat to %s:%d", host, ProxyPort, host, o.EgressPort)
		line("    ip daddr != %s tcp dport { 80, 443 } dnat to %s:%d", host, host, o.EgressPort)
	}
	line("  }")
	line("}")

	line("table inet tp_filter {")
	line("  chain output {")
	line("    type filter hook output priority 0; policy accept;")
	line("    meta skuid 0 accept")
	line("    oifname \"lo\" accept")
	line("    ct state established,related accept")
	line("    meta nfproto ipv6 drop")
	line("    ip daddr %s udp dport 53 accept", gw)
	line("    ip daddr %s tcp dport 53 accept", gw)
	// After the redirects above these are the only host ports a member may use.
	var hostPorts []string
	if o.InternalPort != 0 {
		hostPorts = append(hostPorts, fmt.Sprint(o.InternalPort))
	}
	if o.EgressPort != 0 {
		hostPorts = append(hostPorts, fmt.Sprint(o.EgressPort))
	}
	if len(hostPorts) > 0 {
		line("    ip daddr %s tcp dport { %s } accept", host, strings.Join(hostPorts, ", "))
	}
	line("    ip daddr %s drop", host)
	line("    tcp dport { 80, 443 } drop") // reached only when no proxy is configured
	if o.Policy == PolicyOpen {
		line("    ip daddr { %s } drop", strings.Join(privateRanges, ", "))
		// TODO(egress policy): other ports are allowed to public addresses now. The space's
		// network policy may list destinations for them (vm-networking.md section 3).
		line("    accept")
	} else {
		line("    drop")
	}
	line("  }")
	line("  chain input {")
	line("    type filter hook input priority 0; policy accept;")
	line("  }")
	line("}")
	return b.String()
}
