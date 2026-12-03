//go:build unix

package browser

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A stand-in for certutil that records how it was called.
func fakeCertutil(t *testing.T, dir string) (path, log string) {
	t.Helper()
	log = filepath.Join(dir, "certutil.log")
	path = filepath.Join(dir, "certutil")
	script := "#!/bin/sh\necho \"$@\" >> " + log + "\ncase \"$*\" in *' -N '*) touch \"${2#sql:}/cert9.db\";; esac\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path, log
}

func TestImportCAPutsTheSpaceCAInChromiumsNSSDatabase(t *testing.T) {
	dir := t.TempDir()
	certutil, log := fakeCertutil(t, dir)
	ca := filepath.Join(dir, "ca.pem")
	if err := os.WriteFile(ca, []byte("-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	m := NewManager(Config{ProfileDir: filepath.Join(dir, "profile"), CAFile: ca, Certutil: certutil})
	m.importCA()
	out, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	calls := strings.Split(strings.TrimSpace(string(out)), "\n")
	db := "sql:" + filepath.Join(dir, "profile", ".pki", "nssdb")
	want := []string{
		"-d " + db + " -N --empty-password",
		"-d " + db + " -D -n turnpanel-space-ca",
		"-d " + db + " -A -n turnpanel-space-ca -t C,, -i " + ca,
	}
	if len(calls) != len(want) {
		t.Fatalf("calls %q, want %q", calls, want)
	}
	for i := range want {
		if calls[i] != want[i] {
			t.Errorf("call %d: %q, want %q", i, calls[i], want[i])
		}
	}
}

func TestImportCADoesNothingWithoutTheFileOrTheTool(t *testing.T) {
	dir := t.TempDir()
	certutil, log := fakeCertutil(t, dir)
	NewManager(Config{ProfileDir: dir, CAFile: filepath.Join(dir, "missing.pem"), Certutil: certutil}).importCA()
	if _, err := os.Stat(log); err == nil {
		t.Error("no CA file means certutil is not run")
	}
	ca := filepath.Join(dir, "ca.pem")
	_ = os.WriteFile(ca, []byte("x"), 0o644)
	NewManager(Config{ProfileDir: dir, CAFile: ca, Certutil: filepath.Join(dir, "no-such-tool")}).importCA()
	NewManager(Config{ProfileDir: dir}).importCA()
}
