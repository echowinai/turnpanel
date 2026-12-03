package fs

import (
	"os"
	"sync"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Secrets delivers file-mode secrets and removes them when the job's processes
// have ended (vm-networking.md section 4).
type Secrets struct {
	Service *Service
	// IdleTTL removes a job's files if no process of that job ever starts, so a
	// job that fails before launching does not leave a secret on disk.
	IdleTTL time.Duration

	mu      sync.Mutex
	files   map[string][]string // jobID -> real paths
	timer   map[string]*time.Timer
	running map[string]int
}

type SecretRequest struct {
	User  string
	Path  string
	Bytes []byte
	Mode  os.FileMode
	JobID string
}

func (s *Secrets) Write(r SecretRequest) error {
	if r.JobID == "" {
		return protocol.Errf(protocol.CodeInvalidInput, "removeWith.jobId is required so the secret can be removed when the job ends.")
	}
	if r.Mode == 0 {
		r.Mode = 0o600
	}
	real, err := s.Service.Paths.Resolve(r.Path)
	if err != nil {
		return err
	}
	err = s.Service.Users.Do(r.User, func() error {
		// Created exclusively-private first, then written, so there is no window
		// where the contents are readable with a looser mode.
		f, err := os.OpenFile(real, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, r.Mode)
		if err != nil {
			return mapErr(err)
		}
		defer f.Close()
		if err := f.Chmod(r.Mode); err != nil {
			return mapErr(err)
		}
		_, err = f.Write(r.Bytes)
		return err
	})
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.files == nil {
		s.init()
	}
	s.files[r.JobID] = append(s.files[r.JobID], real)
	// Only arm the idle timer when nothing is running for the job; otherwise
	// the running processes' end removes the file.
	if s.running[r.JobID] == 0 && s.timer[r.JobID] == nil && s.IdleTTL > 0 {
		job := r.JobID
		s.timer[job] = time.AfterFunc(s.IdleTTL, func() { s.remove(job) })
	}
	return nil
}

func (s *Secrets) init() {
	s.files, s.timer, s.running = map[string][]string{}, map[string]*time.Timer{}, map[string]int{}
}

// ProcessStarted and ProcessEnded track a job's live processes. The files go
// when the last one ends.
func (s *Secrets) ProcessStarted(jobID string) {
	if jobID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.files == nil {
		s.init()
	}
	s.running[jobID]++
	if t := s.timer[jobID]; t != nil {
		t.Stop()
		delete(s.timer, jobID)
	}
}

func (s *Secrets) ProcessEnded(jobID string) {
	if jobID == "" {
		return
	}
	s.mu.Lock()
	if s.files == nil {
		s.init()
	}
	s.running[jobID]--
	last := s.running[jobID] <= 0
	if last {
		delete(s.running, jobID)
	}
	s.mu.Unlock()
	if last {
		s.remove(jobID)
	}
}

func (s *Secrets) remove(jobID string) {
	s.mu.Lock()
	paths := s.files[jobID]
	delete(s.files, jobID)
	if t := s.timer[jobID]; t != nil {
		t.Stop()
		delete(s.timer, jobID)
	}
	s.mu.Unlock()
	for _, p := range paths {
		_ = os.Remove(p)
	}
}

// RemoveAll is for agent shutdown.
func (s *Secrets) RemoveAll() {
	s.mu.Lock()
	jobs := make([]string, 0, len(s.files))
	for j := range s.files {
		jobs = append(jobs, j)
	}
	s.mu.Unlock()
	for _, j := range jobs {
		s.remove(j)
	}
}
