package vmsetup

import (
	"strings"
	"testing"
)

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestParseOptionsDefaultsAndShares(t *testing.T) {
	o, err := ParseOptions(env(map[string]string{EnvShares: "docs=ro,notes=rw", EnvEgressPort: "3128", EnvInternalPort: "40100"}), "base-2026.10.1")
	if err != nil {
		t.Fatal(err)
	}
	if o.DataDevice != "/dev/vdb" || o.Policy != PolicyOpen || o.HostAddr.String() != "192.168.127.254" {
		t.Errorf("defaults: %+v", o)
	}
	if len(o.Shares) != 2 || !o.Shares[0].ReadOnly || o.Shares[1].ReadOnly || o.Shares[1].Name != "notes" {
		t.Errorf("shares: %+v", o.Shares)
	}
	if o.EgressPort != 3128 || o.InternalPort != 40100 {
		t.Errorf("ports: %+v", o)
	}
}

func TestParseOptionsRejectsBadInput(t *testing.T) {
	for name, m := range map[string]map[string]string{
		"share without mode": {EnvShares: "docs"},
		"share path trick":   {EnvShares: "../etc=rw"},
		"reserved name":      {EnvShares: "space=rw"},
		"duplicate":          {EnvShares: "a=ro,a=rw"},
		"policy":             {EnvPolicy: "wide-open"},
		"port":               {EnvEgressPort: "70000"},
		"address":            {EnvGuestAddr: "nonsense"},
	} {
		if _, err := ParseOptions(env(m), "x"); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}

func TestDecideDataDisk(t *testing.T) {
	blank := make([]byte, 128*1024)
	if DecideDataDisk(blank) != DataDiskFormat {
		t.Error("a blank disk is formatted")
	}
	ext4 := make([]byte, 128*1024)
	ext4[1080], ext4[1081] = 0x53, 0xEF
	if DecideDataDisk(ext4) != DataDiskMount {
		t.Error("an ext4 disk is mounted")
	}
	other := make([]byte, 128*1024)
	other[5000] = 1
	if DecideDataDisk(other) != DataDiskUnknown {
		t.Error("a disk with other data is never formatted")
	}
}

func TestRulesetSendsWebTrafficToTheProxy(t *testing.T) {
	o, _ := ParseOptions(env(map[string]string{EnvEgressPort: "3128", EnvInternalPort: "40100"}), "x")
	r := o.Ruleset()
	for _, want := range []string{
		"meta skuid 0 return",
		"ip daddr 192.168.127.254 tcp dport 80 dnat to 192.168.127.254:40100",
		"tcp dport { 80, 443 } dnat to 192.168.127.254:3128",
		"10.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10",
		"meta nfproto ipv6 drop",
	} {
		if !strings.Contains(r, want) {
			t.Errorf("ruleset lacks %q:\n%s", want, r)
		}
	}
	// The allow rule for the host ports must come before the drop of everything else on the host.
	if strings.Index(r, "tcp dport { 40100, 3128 } accept") > strings.Index(r, "ip daddr 192.168.127.254 drop") {
		t.Error("the host ports must be allowed before the rest of the host is dropped")
	}
}

func TestRulesetWithoutAProxyBlocksWebTrafficAndOfflineAllowsNothingElse(t *testing.T) {
	o, _ := ParseOptions(env(nil), "x")
	r := o.Ruleset()
	if strings.Contains(r, "dnat") || !strings.Contains(r, "tcp dport { 80, 443 } drop") {
		t.Errorf("without a proxy web traffic is dropped:\n%s", r)
	}
	off, _ := ParseOptions(env(map[string]string{EnvPolicy: "offline", EnvEgressPort: "3128"}), "x")
	if strings.Contains(off.Ruleset(), "    accept\n  }") {
		t.Errorf("offline must not end with a catch-all accept:\n%s", off.Ruleset())
	}
}

func TestHostsAndResolv(t *testing.T) {
	o, _ := ParseOptions(env(map[string]string{EnvHostname: "spc-1"}), "x")
	if !strings.Contains(o.HostsFile(), "192.168.127.254 turnpanel.internal proxy.turnpanel.internal models.turnpanel.internal") {
		t.Error(o.HostsFile())
	}
	if o.ResolvConf() != "nameserver 192.168.127.1\n" {
		t.Error(o.ResolvConf())
	}
}

func TestParseEnvFile(t *testing.T) {
	f, err := ParseEnvFile(`version = 1

[packages]
apk = ["build-base", "postgresql16-client", # trailing comment
  "ffmpeg"]

[harnesses]
claude-code = "latest"
codex = "0.120.0"

[setup]
# optional
script = ".env/setup.sh"
`)
	if err != nil {
		t.Fatal(err)
	}
	if f.Version != 1 || len(f.APK) != 3 || f.APK[2] != "ffmpeg" || f.Harnesses["codex"] != "0.120.0" || f.SetupScript != ".env/setup.sh" {
		t.Errorf("%+v", f)
	}
	p, err := f.SetupScriptPath("/space")
	if err != nil || p != "/space/.env/setup.sh" {
		t.Errorf("%q %v", p, err)
	}
}

func TestParseEnvFileRefusesDangerousValues(t *testing.T) {
	for name, text := range map[string]string{
		"option as package":  "[packages]\napk = [\"--allow-untrusted\"]\n",
		"shell in package":   "[packages]\napk = [\"curl; rm -rf /\"]\n",
		"unterminated array": "[packages]\napk = [\"a\"\n",
		"bad version":        "version = 2\n",
		"not toml":           "this is not toml\n",
	} {
		if _, err := ParseEnvFile(text); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	for _, script := range []string{"../etc/passwd", "/etc/shadow", "a b", "x;y", "..", "$(id)"} {
		f := EnvFile{SetupScript: script}
		if _, err := f.SetupScriptPath("/space"); err == nil {
			t.Errorf("script %q must be refused", script)
		}
	}
}

func TestEmptyFileIsEmpty(t *testing.T) {
	f, err := ParseEnvFile("")
	if err != nil || len(f.APK) != 0 {
		t.Errorf("%+v %v", f, err)
	}
}

func TestFormatBlocksLeavesSlackOnlyOnBigDisks(t *testing.T) {
	if got := FormatBlocks(524288); got != 524288-256 {
		t.Errorf("a 2 GiB disk: %d", got)
	}
	if got := FormatBlocks(512); got != 512 {
		t.Errorf("a tiny disk keeps its size: %d", got)
	}
}
