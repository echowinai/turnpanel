//go:build linux && !sandboxvm

package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The helper starts its namespaced stages from this same binary, so the test binary must answer them.
func TestMain(m *testing.M) {
	if os.Getenv(stageVar) != "" {
		os.Exit(Main(os.Args[1:]))
	}
	os.Exit(m.Run())
}

func TestUsernsRunsAProgramAsNamespaceRootWithItsBinds(t *testing.T) {
	if _, err := hostMappings(); err != nil {
		t.Skipf("no mapped user namespace here: %v", err)
	}
	if code, err := runOp("probe"); err != nil || code != 0 {
		t.Skipf("user namespaces don't work here (%v, exit %d)", err, code)
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "copies", "cluster.db")
	if err := os.MkdirAll(filepath.Dir(src), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, []byte("the staged copy"), 0o600); err != nil {
		t.Fatal(err)
	}
	view := filepath.Join(dir, "view")
	target := filepath.Join(view, "org", "cluster.db")
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	out := filepath.Join(dir, "out")
	f, err := os.Create(out)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	old := os.Stdout
	os.Stdout = f
	t.Setenv("TP_TEST_VALUE", "passed through")
	code, err := RunUserns(UsernsSpec{Binds: []Bind{{Source: src, Target: target}}, Dir: view},
		[]string{sh, "-c", `id -u; cat org/cluster.db; echo; echo "$TP_TEST_VALUE"; exit 7`})
	os.Stdout = old
	if err != nil {
		t.Fatal(err)
	}
	if code != 7 {
		t.Fatalf("exit %d, want the program's 7", code)
	}
	b, _ := os.ReadFile(out)
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 3 || lines[0] != "0" || lines[1] != "the staged copy" || lines[2] != "passed through" {
		t.Fatalf("output %q", b)
	}
	// The bind lived in the program's mount namespace only.
	if b, _ := os.ReadFile(target); len(b) != 0 {
		t.Fatalf("the bind is visible outside: %q", b)
	}
}
