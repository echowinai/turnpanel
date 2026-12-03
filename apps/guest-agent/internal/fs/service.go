package fs

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"syscall"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
)

// MaxChunk bounds one fs.read or fs.write. Contents travel base64-encoded
// inside a control frame, which is limited to 1 MiB, so larger files are
// moved in several calls with offsets.
const MaxChunk = 512 << 10

type Service struct {
	Paths PathMapper
	Users users.Backend
}

type Entry struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Mode    uint32 `json:"mode"`
	IsDir   bool   `json:"isDir"`
	IsLink  bool   `json:"isSymlink"`
	ModTime string `json:"modifiedAt"`
}

func entryOf(name string, info fs.FileInfo) Entry {
	return Entry{
		Name: name, Size: info.Size(), Mode: uint32(info.Mode().Perm()),
		IsDir: info.IsDir(), IsLink: info.Mode()&fs.ModeSymlink != 0,
		ModTime: info.ModTime().UTC().Format(time.RFC3339Nano),
	}
}

// checkWrite refuses a change under a read-only granted folder, where the mapper knows about them.
func (s *Service) checkWrite(vmPath string) error {
	if w, ok := s.Paths.(WriteChecker); ok {
		return w.CheckWrite(vmPath)
	}
	return nil
}

// as resolves the path, then runs fn as the member.
func (s *Service) as(user, vmPath string, fn func(real string) error) error {
	real, err := s.Paths.Resolve(vmPath)
	if err != nil {
		return err
	}
	return s.Users.Do(user, func() error { return fn(real) })
}

func (s *Service) List(user, p string) (entries []Entry, err error) {
	err = s.as(user, p, func(real string) error {
		des, err := os.ReadDir(real)
		if err != nil {
			return mapErr(err)
		}
		entries = make([]Entry, 0, len(des))
		for _, de := range des {
			info, err := de.Info()
			if err != nil {
				continue // vanished between ReadDir and Info
			}
			entries = append(entries, entryOf(de.Name(), info))
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
		return nil
	})
	return
}

func (s *Service) Stat(user, p string, follow bool) (e Entry, err error) {
	stat := os.Lstat
	if follow {
		stat = os.Stat
	}
	err = s.as(user, p, func(real string) error {
		info, err := stat(real)
		if err != nil {
			if errors.Is(err, syscall.ENOTDIR) {
				return mapErr(fs.ErrNotExist)
			}
			return mapErr(err)
		}
		e = entryOf(filepath.Base(real), info)
		return nil
	})
	return
}

func (s *Service) Read(user, p string, offset int64, length int) (data []byte, eof bool, err error) {
	if length <= 0 || length > MaxChunk {
		length = MaxChunk
	}
	err = s.as(user, p, func(real string) error {
		f, err := os.Open(real)
		if err != nil {
			return mapErr(err)
		}
		defer f.Close()
		buf := make([]byte, length)
		n, err := f.ReadAt(buf, offset)
		if err != nil && !errors.Is(err, io.EOF) {
			return mapErr(err)
		}
		data, eof = buf[:n], errors.Is(err, io.EOF) || n < length
		return nil
	})
	return
}

type WriteOptions struct {
	Mode   os.FileMode
	Offset int64
	Append bool
	// Truncate starts the file over; the first chunk of an upload sets it.
	Truncate bool
	// MakeDirs creates missing parent folders.
	MakeDirs bool
	// Exclusive creates a new file and fails if its name already exists.
	Exclusive bool
}

func (s *Service) Write(user, p string, data []byte, o WriteOptions) error {
	if len(data) > MaxChunk {
		return protocol.Errf(protocol.CodeInvalidInput,
			"a write is limited to %d bytes per call. Send the file in several writes with an offset.", MaxChunk)
	}
	if o.Mode == 0 {
		o.Mode = 0o644
	}
	if err := s.checkWrite(p); err != nil {
		return err
	}
	return s.as(user, p, func(real string) error {
		if o.MakeDirs {
			if err := os.MkdirAll(filepath.Dir(real), 0o755); err != nil {
				return mapErr(err)
			}
		}
		flags := os.O_WRONLY | os.O_CREATE
		if o.Exclusive {
			flags |= os.O_EXCL
		}
		if o.Append {
			flags |= os.O_APPEND
		}
		if o.Truncate {
			flags |= os.O_TRUNC
		}
		f, err := os.OpenFile(real, flags, o.Mode)
		if err != nil {
			return mapErr(err)
		}
		defer f.Close()
		if o.Append {
			_, err = f.Write(data)
		} else {
			_, err = f.WriteAt(data, o.Offset)
		}
		return mapErr(err)
	})
}

func (s *Service) Delete(user, p string, recursive bool) error {
	if err := s.checkWrite(p); err != nil {
		return err
	}
	return s.as(user, p, func(real string) error {
		if recursive {
			return mapErr(os.RemoveAll(real))
		}
		return mapErr(os.Remove(real))
	})
}

func (s *Service) Mkdir(user, p string) error {
	if err := s.checkWrite(p); err != nil {
		return err
	}
	return s.as(user, p, func(real string) error { return mapErr(os.Mkdir(real, 0o755)) })
}

func (s *Service) Copy(user, from, to string) error {
	if err := s.checkWrite(to); err != nil {
		return err
	}
	realTo, err := s.Paths.Resolve(to)
	if err != nil {
		return err
	}
	return s.as(user, from, func(realFrom string) error {
		info, err := os.Lstat(realFrom)
		if err != nil {
			return mapErr(err)
		}
		if !info.Mode().IsRegular() {
			return protocol.Errf(protocol.CodeInvalidInput, "only regular files can be copied this way.")
		}
		src, err := os.Open(realFrom)
		if err != nil {
			return mapErr(err)
		}
		defer src.Close()
		dst, err := os.OpenFile(realTo, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
		if err != nil {
			return mapErr(err)
		}
		_, copyErr := io.Copy(dst, src)
		closeErr := dst.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(realTo)
			if copyErr != nil {
				return mapErr(copyErr)
			}
			return mapErr(closeErr)
		}
		return nil
	})
}

func (s *Service) Rename(user, from, to string) error {
	if err := s.checkWrite(from); err != nil {
		return err
	}
	if err := s.checkWrite(to); err != nil {
		return err
	}
	realTo, err := s.Paths.Resolve(to)
	if err != nil {
		return err
	}
	return s.as(user, from, func(realFrom string) error { return mapErr(os.Rename(realFrom, realTo)) })
}

// mapErr turns OS errors into errors the host can act on. The message names
// the cause without leaking real host paths from host mode.
func mapErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, fs.ErrNotExist):
		return protocol.Errf(protocol.CodeNotFound, "that file or folder does not exist.")
	case errors.Is(err, fs.ErrPermission):
		return protocol.Errf(protocol.CodeForbidden, "this user is not allowed to do that to the file or folder.")
	case errors.Is(err, fs.ErrExist):
		return protocol.Errf(protocol.CodeInvalidInput, "a file or folder with that name already exists.")
	default:
		return err
	}
}

// Publish exposes a completed upload atomically, refusing an existing destination when requested.
func (s *Service) Publish(user, from, to string, exclusive bool) error {
	if err := s.checkWrite(from); err != nil {
		return err
	}
	if err := s.checkWrite(to); err != nil {
		return err
	}
	realTo, err := s.Paths.Resolve(to)
	if err != nil {
		return err
	}
	return s.as(user, from, func(realFrom string) error {
		if exclusive {
			if err := os.Link(realFrom, realTo); err != nil {
				return mapErr(err)
			}
			return mapErr(os.Remove(realFrom))
		}
		return mapErr(os.Rename(realFrom, realTo))
	})
}
