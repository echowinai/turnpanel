package fs

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

func newSecrets(t *testing.T, ttl time.Duration) (*Secrets, string) {
	root, m := newRoot(t)
	return &Secrets{Service: &Service{Paths: m, Users: &users.Host{}}, IdleTTL: ttl}, root
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func TestSecretFileIsPrivateAndRemovedWhenLastProcessEnds(t *testing.T) {
	s, root := newSecrets(t, time.Minute)
	req := SecretRequest{User: "m-abc", Path: "/home/m-abc/.token", Bytes: []byte("s3cret"), JobID: "job1"}
	if err := s.Write(req); err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(root, "home/m-abc/.token")
	st, _ := os.Stat(real)
	if st == nil {
		t.Fatal("the secret file wasn't written")
	}
	// Windows has no POSIX permission bits (Go reports 0666 or 0444); the file is private by its folder's ACL.
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("expected a 0600 file, got %v", st.Mode().Perm())
	}
	s.ProcessStarted("job1")
	s.ProcessStarted("job1")
	s.ProcessEnded("job1")
	if !exists(real) {
		t.Fatal("must stay while another process of the job runs")
	}
	s.ProcessEnded("job1")
	if exists(real) {
		t.Fatal("must be removed when the job's last process ends")
	}
}

func TestSecretWithoutAnyProcessIsRemovedAfterIdleTTL(t *testing.T) {
	s, root := newSecrets(t, 30*time.Millisecond)
	if err := s.Write(SecretRequest{User: "m-abc", Path: "/work/k", Bytes: []byte("x"), JobID: "j"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if exists(filepath.Join(root, "work/k")) {
		t.Fatal("an unused secret must not stay on disk")
	}
}

func TestSecretWrittenWhileJobRunsSurvivesTheIdleTTL(t *testing.T) {
	s, root := newSecrets(t, 30*time.Millisecond)
	s.ProcessStarted("j")
	_ = s.Write(SecretRequest{User: "m-abc", Path: "/work/k", Bytes: []byte("x"), JobID: "j"})
	time.Sleep(150 * time.Millisecond)
	if !exists(filepath.Join(root, "work/k")) {
		t.Fatal("removed while the job was still running")
	}
	s.ProcessEnded("j")
	if exists(filepath.Join(root, "work/k")) {
		t.Fatal("should go with the job")
	}
}

func TestSecretRequiresAJobAndStaysInsideTheSpace(t *testing.T) {
	s, _ := newSecrets(t, time.Minute)
	if err := s.Write(SecretRequest{User: "m-abc", Path: "/work/k", Bytes: []byte("x")}); err == nil {
		t.Error("a job id is required")
	}
	if err := s.Write(SecretRequest{User: "m-abc", Path: "/etc/k", Bytes: []byte("x"), JobID: "j"}); err == nil {
		t.Error("path outside the space must be refused")
	}
}
