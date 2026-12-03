package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTheFilterRefusesTheDeniedCallsAndANewUserNamespace(t *testing.T) {
	a := Arch{Audit: 0xc00000b7, Denied: []uint32{219, 280}, Clone: 220, Unshare: 97, Clone3: 435, X32: true}
	prog := Filter(a)
	cases := []struct {
		name     string
		arch, nr uint32
		arg0     uint32
		want     uint32
	}{
		{"an ordinary call", a.Audit, 63, 0, retAllow},
		{"keyctl", a.Audit, 219, 0, retErrno | ePerm},
		{"bpf", a.Audit, 280, 0, retErrno | ePerm},
		{"clone3, so libc falls back to clone", a.Audit, 435, 0, retErrno | eNoSys},
		{"clone for a thread", a.Audit, 220, 0x3d0f00, retAllow},
		{"clone with a new user namespace", a.Audit, 220, cloneNewUser | 0x11, retErrno | ePerm},
		{"unshare of a mount namespace", a.Audit, 97, 0x00020000, retAllow},
		{"unshare of a user namespace", a.Audit, 97, cloneNewUser, retErrno | ePerm},
		{"another architecture", 0x40000003, 63, 0, retErrno | ePerm},
		{"the x32 ABI", a.Audit, x32Bit | 63, 0, retErrno | ePerm},
	}
	for _, c := range cases {
		if got := Evaluate(prog, c.arch, c.nr, c.arg0); got != c.want {
			t.Errorf("%s: got %#x, want %#x", c.name, got, c.want)
		}
	}
}

func TestTheMachineTableBuildsAFilterThatAllowsReads(t *testing.T) {
	prog := Filter(HostArch)
	if len(prog) > 255 {
		t.Fatalf("%d instructions: jumps must fit in a byte", len(prog))
	}
	for _, nr := range HostArch.Denied {
		if Evaluate(prog, HostArch.Audit, nr, 0) != retErrno|ePerm {
			t.Errorf("call %d should be refused", nr)
		}
	}
	if Evaluate(prog, HostArch.Audit, 0, 0) != retAllow {
		t.Error("call 0 (read or io_setup) should be allowed")
	}
}

func TestSubordinateIDsAreFoundByNameOrNumber(t *testing.T) {
	file := "sam:100000:65536\n# comment\n998:200000:65536\nlee:300000:1000\n"
	if start, ok := FindSubIDs(file, "sam", 1000); !ok || start != 100000 {
		t.Errorf("by name: %d %v", start, ok)
	}
	if start, ok := FindSubIDs(file, "turnpanel", 998); !ok || start != 200000 {
		t.Errorf("by number: %d %v", start, ok)
	}
	if _, ok := FindSubIDs(file, "lee", 1001); ok {
		t.Error("a range too small for 65535 ids is no range")
	}
	if got := strings.Join(MapArgs(Mappings(998, 200000)), " "); got != "0 998 1 1 200000 65535" {
		t.Errorf("newuidmap arguments: %s", got)
	}
}

func TestTheDefaultACLGivesTheServiceAccountReadAndWrite(t *testing.T) {
	b := DefaultACL(998)
	if len(b) != 4+5*8 || b[0] != 2 {
		t.Fatalf("%x", b)
	}
	// The named user entry: tag 2, rwx, id 998.
	if b[12] != 2 || b[14] != 7 || b[16] != 0xe6 || b[17] != 0x03 {
		t.Errorf("named user entry: %x", b[12:20])
	}
}

func config(t *testing.T) (Config, string) {
	t.Helper()
	dir := t.TempDir()
	for _, d := range []string{"data", "spaces/s1/folder", "home/sam/project"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	folder := filepath.Join(dir, "data/spaces/s1/folder")
	_ = os.MkdirAll(folder, 0o755)
	return Config{
		SpaceID: "space_1", Vcpus: 2, MemoryMiB: 2048,
		Image: "/i/base.img", Rootfs: "/i/base.rootfs", Data: "/d", GuestSocket: "/r/g/g.sock",
		Network: Network{Socket: "/r/n.sock", Local: "/r/c.sock", Mac: "5a:94:ef:e4:0c:ee"},
		Exec:    Exec{Path: "/usr/lib/turnpanel/tp-guest", Args: []string{"-mode", "container"}},
		Console: "/l/console.log",
		Shares:  []Share{{Tag: "space", Path: folder, Kind: "space", ExpectedPath: folder}},
		Protected: Protected{
			DataDir: filepath.Join(dir, "data"),
			Home:    filepath.Join(dir, "home/sam"),
		},
	}, dir
}

func TestAConfigNeedsOneSpaceFolderAndPlainNames(t *testing.T) {
	c, _ := config(t)
	if err := c.validate(); err != nil {
		t.Fatal(err)
	}
	bad := c
	bad.Shares = nil
	if bad.validate() == nil {
		t.Error("no space folder share")
	}
	bad = c
	bad.Shares = append(append([]Share{}, c.Shares...), Share{Tag: "../x", Path: "/x", Kind: "granted"})
	if bad.validate() == nil {
		t.Error("a share name with a slash")
	}
	bad = c
	bad.Rootfs = "relative"
	if bad.validate() == nil {
		t.Error("a relative path")
	}
	bad = c
	bad.GuestSocket = "/r/g.sock"
	if bad.validate() == nil {
		t.Error("a guest socket beside the network sockets, whose folder the container would see")
	}
}

func TestSharesFollowTheRulesOfAVM(t *testing.T) {
	c, dir := config(t)
	space := c.Shares[0]
	if _, err := CheckShare(space, c.Protected); err != nil {
		t.Errorf("the space folder: %v", err)
	}
	link := filepath.Join(dir, "elsewhere")
	if err := os.Symlink(filepath.Join(dir, "home/sam"), link); err != nil {
		t.Fatal(err)
	}
	moved := space
	moved.Path = link
	if _, err := CheckShare(moved, c.Protected); err == nil {
		t.Error("a space folder that resolves elsewhere is refused")
	}
	granted := func(p string) error {
		_, err := CheckShare(Share{Tag: "x", Path: p, Kind: "granted"}, c.Protected)
		return err
	}
	if err := granted(filepath.Join(dir, "home/sam/project")); err != nil {
		t.Errorf("a folder inside home: %v", err)
	}
	for _, p := range []string{filepath.Join(dir, "home/sam"), filepath.Join(dir, "home"), "/etc", filepath.Join(dir, "data/spaces")} {
		if err := granted(p); err == nil {
			t.Errorf("%s should be refused", p)
		} else if _, ok := err.(*Refusal); !ok {
			t.Errorf("%s: a refusal, not %T", p, err)
		}
	}
	if err := granted(link); err == nil {
		t.Error("a link is judged by where it leads")
	}
}
