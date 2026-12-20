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

// UnpackOptions say who unpacked files belong to.
type UnpackOptions struct {
	Step func() error
	// Chown, when set, gives each entry its owner. Nil leaves everything to whoever runs the agent,
	// as in host mode where every file belongs to the service account.
	Chown func(path string, uid, gid int) error
	// LookupUser finds a Linux user by name: its uid and primary gid.
	LookupUser func(name string) (uid, gid int, ok bool)
}

// UnpackCounts is what fs.unpack answers at the end.
type UnpackCounts struct {
	Files int `json:"files"`
	Dirs  int `json:"dirs"`
	Links int `json:"links"`
}

type pendingDir struct {
	real string
	hdr  *tar.Header
}

// Unpack reads a tar from r into root, which it creates if missing. It refuses entries that would
// land outside root or be written through a link, and replaces (never follows) what is in the way.
// Owners come from the header's user name, never its numbers, which are the old space's.
func Unpack(root string, r io.Reader, o UnpackOptions) (UnpackCounts, error) {
	var c UnpackCounts
	if err := os.MkdirAll(root, 0o755); err != nil {
		return c, mapErr(err)
	}
	owners := map[string][2]int{}
	owner := func(name string) (int, int) {
		if ids, ok := owners[name]; ok {
			return ids[0], ids[1]
		}
		ids := [2]int{0, 0} // a user that doesn't exist here: root
		if name != "" && o.LookupUser != nil {
			if uid, gid, ok := o.LookupUser(name); ok {
				ids = [2]int{uid, gid}
			}
		}
		owners[name] = ids
		return ids[0], ids[1]
	}
	chown := func(real string, hdr *tar.Header) error {
		if o.Chown == nil {
			return nil
		}
		uid, gid := owner(hdr.Uname)
		return o.Chown(real, uid, gid)
	}
	// Folders get their owner, mode and time last: writing into a folder changes its time, and a
	// read-only folder could not take its contents in host mode.
	var dirs []pendingDir
	tr := tar.NewReader(r)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return c, protocol.Errf(protocol.CodeInvalidInput, "the archive is not a valid tar: %v", err)
		}
		if o.Step != nil {
			if err := o.Step(); err != nil {
				return c, err
			}
		}
		switch hdr.Typeflag {
		case tar.TypeDir, tar.TypeReg, tar.TypeSymlink, tar.TypeLink:
		default:
			continue // sockets, devices and named pipes are never unpacked
		}
		rel, err := localName(hdr.Name)
		if err != nil {
			return c, err
		}
		if rel == "." {
			continue
		}
		real := filepath.Join(root, filepath.FromSlash(rel))
		if err := clearPath(root, rel, hdr.Typeflag == tar.TypeDir); err != nil {
			return c, err
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.Mkdir(real, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return c, mapErr(err)
			}
			dirs = append(dirs, pendingDir{real, hdr})
			c.Dirs++
			continue
		case tar.TypeSymlink:
			if err := os.Symlink(hdr.Linkname, real); err != nil {
				return c, mapErr(err)
			}
			c.Links++
			// A link's own mode and time mean nothing on Linux; only its owner is set.
			if err := chown(real, hdr); err != nil {
				return c, err
			}
			continue
		case tar.TypeLink:
			src, err := localName(hdr.Linkname)
			if err != nil {
				return c, err
			}
			if err := noLinkOnPath(root, src, true); err != nil {
				return c, err
			}
			srcReal := filepath.Join(root, filepath.FromSlash(src))
			if info, err := os.Lstat(srcReal); err != nil || !info.Mode().IsRegular() {
				return c, protocol.Errf(protocol.CodeInvalidInput, "the hard link %q points at something that is not a file in the archive.", hdr.Name)
			}
			if err := os.Link(srcReal, real); err != nil {
				return c, mapErr(err)
			}
			c.Files++
			continue
		}
		if err := writeFile(real, tr); err != nil {
			return c, err
		}
		c.Files++
		if err := finish(real, hdr, chown); err != nil {
			return c, err
		}
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if o.Step != nil {
			if err := o.Step(); err != nil {
				return c, err
			}
		}
		if err := finish(dirs[i].real, dirs[i].hdr, chown); err != nil {
			return c, err
		}
	}
	return c, nil
}

func writeFile(real string, r io.Reader) error {
	f, err := os.OpenFile(real, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return mapErr(err)
	}
	_, err = io.Copy(f, r)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// finish gives an entry its owner, then its mode (a chown can clear setgid), then its time.
func finish(real string, hdr *tar.Header, chown func(string, *tar.Header) error) error {
	if err := chown(real, hdr); err != nil {
		return err
	}
	mode := hdr.FileInfo().Mode() & (fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky)
	if err := os.Chmod(real, mode); err != nil {
		return mapErr(err)
	}
	if !hdr.ModTime.IsZero() {
		if err := os.Chtimes(real, time.Time{}, hdr.ModTime); err != nil {
			return mapErr(err)
		}
	}
	return nil
}

// localName cleans an archive name and refuses one that is absolute or climbs out of the root.
func localName(name string) (string, error) {
	clean := path.Clean(name)
	if path.IsAbs(name) || strings.Contains(name, `\`) || !filepath.IsLocal(filepath.FromSlash(clean)) {
		return "", protocol.Errf(protocol.CodeInvalidInput, "the archive entry %q is outside the folder being unpacked.", name)
	}
	return clean, nil
}

// clearPath makes way for rel: no folder on the way may be a link, missing folders are made, and
// whatever is at rel itself is removed unless both it and the new entry are folders.
func clearPath(root, rel string, isDir bool) error {
	if err := noLinkOnPath(root, rel, false); err != nil {
		return err
	}
	parent := filepath.Join(root, filepath.FromSlash(path.Dir(rel)))
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return mapErr(err)
	}
	real := filepath.Join(root, filepath.FromSlash(rel))
	info, err := os.Lstat(real)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return mapErr(err)
	}
	if isDir && info.IsDir() {
		return nil
	}
	// RemoveAll removes a link itself, not what it points at.
	return mapErr(os.RemoveAll(real))
}

// noLinkOnPath refuses rel when a folder on its way below root (and, with self, rel itself) is a
// symbolic link, so nothing is ever written through one.
func noLinkOnPath(root, rel string, self bool) error {
	parts := strings.Split(rel, "/")
	if !self {
		parts = parts[:len(parts)-1]
	}
	cur := root
	for _, p := range parts {
		cur = filepath.Join(cur, p)
		info, err := os.Lstat(cur)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return mapErr(err)
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return protocol.Errf(protocol.CodeInvalidInput, "the archive entry %q would be written through a symbolic link.", rel)
		}
	}
	return nil
}
