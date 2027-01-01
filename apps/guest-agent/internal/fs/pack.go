package fs

import (
	"archive/tar"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// PackOptions choose what fs.pack leaves out of the tree (space-migration.md section 1.3).
type PackOptions struct {
	Step func() error
	// Exclude are patterns relative to the root with "/" separators. "**/" at the start matches at
	// any depth and a trailing "/" matches folders only.
	Exclude []string
	// LeaveOutRebuildable skips folders a project can rebuild (node_modules, virtual environments...).
	LeaveOutRebuildable bool
}

// Measurement is what packing would carry, for the migration plan.
type Measurement struct {
	Files int   `json:"files"`
	Bytes int64 `json:"bytes"`
	// RebuildableBytes is what LeaveOutRebuildable leaves out (or would, when it is off).
	RebuildableBytes int64 `json:"rebuildableBytes"`
	Links            int   `json:"links"`
}

// rebuildableNames are folders that are rebuilt rather than copied, at any depth.
var rebuildableNames = map[string]bool{"node_modules": true, ".next": true, ".turbo": true, "__pycache__": true}

func (o PackOptions) validate() error {
	for _, p := range o.Exclude {
		if _, err := path.Match(strings.TrimPrefix(strings.TrimSuffix(p, "/"), "**/"), ""); err != nil || p == "" {
			return protocol.Errf(protocol.CodeInvalidInput, "the exclude pattern %q is not valid.", p)
		}
	}
	return nil
}

func (o PackOptions) excluded(rel string, isDir bool) bool {
	for _, p := range o.Exclude {
		if matchExclude(p, rel, isDir) {
			return true
		}
	}
	return false
}

func matchExclude(pattern, rel string, isDir bool) bool {
	if strings.HasSuffix(pattern, "/") {
		if !isDir {
			return false
		}
		pattern = strings.TrimSuffix(pattern, "/")
	}
	pattern = strings.TrimPrefix(pattern, "/")
	anyDepth := strings.HasPrefix(pattern, "**/")
	pattern = strings.TrimPrefix(pattern, "**/")
	if ok, _ := path.Match(pattern, rel); ok {
		return true
	}
	if anyDepth {
		for i := 0; i < len(rel); i++ {
			if rel[i] == '/' {
				if ok, _ := path.Match(pattern, rel[i+1:]); ok {
					return true
				}
			}
		}
	}
	return false
}

// rebuildable says whether the folder real (named name, inside parent) is one a project rebuilds.
func rebuildable(real, name, parent string) bool {
	if rebuildableNames[name] || isFile(filepath.Join(real, "pyvenv.cfg")) {
		return true
	}
	return name == "target" && isFile(filepath.Join(parent, "Cargo.toml"))
}

func isFile(p string) bool {
	info, err := os.Lstat(p)
	return err == nil && !info.IsDir()
}

// visitFunc sees each entry below the root; for a folder it answers whether to go into it.
type visitFunc func(rel, real string, info fs.FileInfo, rebuild bool) (descend bool, err error)

// walkTree visits everything under root in name order without following links. rebuild is true for
// entries in a rebuildable folder (and the folder itself). Patterns in o.Exclude are skipped here.
func walkTree(root string, o PackOptions, visit visitFunc) error {
	info, err := os.Stat(root)
	if err != nil {
		return mapErr(err)
	}
	if !info.IsDir() {
		return protocol.Errf(protocol.CodeInvalidInput, "the root to pack is not a folder.")
	}
	return walkDir(root, "", false, o, visit)
}

func walkDir(real, rel string, rebuild bool, o PackOptions, visit visitFunc) error {
	des, err := os.ReadDir(real)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && rel != "" {
			return nil // removed while walking
		}
		return mapErr(err)
	}
	for _, de := range des {
		if o.Step != nil {
			if err := o.Step(); err != nil {
				return err
			}
		}
		childRel := path.Join(rel, de.Name())
		childReal := filepath.Join(real, de.Name())
		info, err := de.Info()
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return mapErr(err)
		}
		if o.excluded(childRel, info.IsDir()) {
			continue
		}
		childRebuild := rebuild || (info.IsDir() && rebuildable(childReal, de.Name(), real))
		descend, err := visit(childRel, childReal, info, childRebuild)
		if err != nil {
			return err
		}
		if descend && info.IsDir() {
			if err := walkDir(childReal, childRel, childRebuild, o, visit); err != nil {
				return err
			}
		}
	}
	return nil
}

// packable is what a tar carries: folders, regular files and links. Sockets, devices and named
// pipes are always left out.
func packable(m fs.FileMode) bool {
	return m.IsDir() || m.IsRegular() || m&fs.ModeSymlink != 0
}

// Measure counts what Pack would write.
func Measure(root string, o PackOptions) (Measurement, error) {
	var m Measurement
	if err := o.validate(); err != nil {
		return m, err
	}
	err := walkTree(root, o, func(_, _ string, info fs.FileInfo, rebuild bool) (bool, error) {
		mode := info.Mode()
		if !packable(mode) {
			return false, nil
		}
		if rebuild && mode.IsRegular() {
			m.RebuildableBytes += info.Size()
		}
		// The rebuildable folders are walked either way, so the plan can say what the switch saves.
		if rebuild && o.LeaveOutRebuildable {
			return true, nil
		}
		switch {
		case mode.IsRegular():
			m.Files++
			m.Bytes += info.Size()
		case mode&fs.ModeSymlink != 0:
			m.Links++
		}
		return true, nil
	})
	return m, err
}

// Pack writes a tar of everything under root to w. Names are relative to root; each header carries
// the owner's user and group names (userName and groupName replace the system lookup when set) so
// the target can give files to the same people. Links are stored, never followed; hard links are
// stored as regular files.
func Pack(root string, o PackOptions, w io.Writer, userName, groupName func(id int) string) error {
	if err := o.validate(); err != nil {
		return err
	}
	tw := tar.NewWriter(w)
	err := walkTree(root, o, func(rel, real string, info fs.FileInfo, rebuild bool) (bool, error) {
		mode := info.Mode()
		if !packable(mode) || (rebuild && o.LeaveOutRebuildable) {
			return false, nil
		}
		link := ""
		if mode&fs.ModeSymlink != 0 {
			var err error
			if link, err = os.Readlink(real); err != nil {
				return false, mapErr(err)
			}
		}
		hdr, err := tar.FileInfoHeader(info, link)
		if err != nil {
			return false, err
		}
		hdr.Name = rel
		if mode.IsDir() {
			hdr.Name += "/"
		}
		if userName != nil {
			hdr.Uname = userName(hdr.Uid)
		}
		if groupName != nil {
			hdr.Gname = groupName(hdr.Gid)
		}
		hdr.AccessTime, hdr.ChangeTime = time.Time{}, time.Time{}
		if !mode.IsRegular() {
			return true, tw.WriteHeader(hdr)
		}
		f, err := os.Open(real)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return false, nil
			}
			return false, mapErr(err)
		}
		defer f.Close()
		if err := tw.WriteHeader(hdr); err != nil {
			return false, err
		}
		if _, err := io.CopyN(tw, f, hdr.Size); err != nil {
			if errors.Is(err, io.EOF) {
				// The space is paused while it is packed, so a file that shrinks is a real problem.
				return false, errors.New(rel + " got shorter while it was packed")
			}
			return false, err
		}
		return false, nil
	})
	if err != nil {
		return err
	}
	return tw.Close()
}
