package fs

import (
	"archive/tar"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// DefaultRootAreas are the folders a restore writes into, the only places RootFiles reaches.
var DefaultRootAreas = []string{"/data", "/work", "/space", "/home"}

// RootFiles are fs.exists, fs.move and fs.remove: root's own file operations, so a restore can put
// back any member's files and those directly in /data (backups.md section 7.2). Unlike fs.stat,
// fs.rename and fs.delete they act as the agent, not as a member, so they stay inside Areas, never
// touch an area itself (only fs.exists may name one) and refuse a path whose folders below the
// area pass through a symbolic link.
type RootFiles struct {
	Paths PathMapper
	// Areas are the VM folders reached; nil is DefaultRootAreas. Tests name their own.
	Areas []string
	// Chown gives a folder fs.move makes the owner of the folder it is made in. Nil leaves it to
	// whoever runs the agent, as in host mode.
	Chown func(path string, uid, gid int) error
}

func (r *RootFiles) areas() []string {
	if r.Areas != nil {
		return r.Areas
	}
	return DefaultRootAreas
}

// check refuses a path that is not absolute and clean or not inside an area, and answers the area
// it is in. The area itself is refused unless areaOK.
func (r *RootFiles) check(vmPath string, areaOK bool) (string, error) {
	if !path.IsAbs(vmPath) {
		return "", notAbsolute(vmPath)
	}
	if path.Clean(vmPath) != vmPath {
		return "", protocol.Errf(protocol.CodeInvalidInput,
			"the path %q is not clean. Name it without \"..\", \".\", repeated or trailing slashes.", vmPath)
	}
	for _, area := range r.areas() {
		if vmPath == area {
			if !areaOK {
				return "", protocol.Errf(protocol.CodeForbidden, "%s itself can't be moved or removed, only what is in it.", area)
			}
			return area, nil
		}
		if strings.HasPrefix(vmPath, area+"/") {
			return area, nil
		}
	}
	return "", protocol.Errf(protocol.CodeForbidden,
		"the path %q is outside the folders a restore reaches: %s.", vmPath, strings.Join(r.areas(), ", "))
}

// resolve maps a checked path to its real path. The last part is never followed, so a link is
// moved, removed or seen as itself, dangling or not.
func (r *RootFiles) resolve(vmPath, area string) (string, error) {
	if vmPath == area {
		return r.Paths.Resolve(vmPath)
	}
	parent, err := r.Paths.Resolve(path.Dir(vmPath))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, path.Base(vmPath)), nil
}

// noLinkedFolders refuses a path whose existing folders between the area and its last part include
// a symbolic link, which would let root write where the link points.
func (r *RootFiles) noLinkedFolders(vmPath, area string) error {
	if vmPath == area {
		return nil
	}
	rest := strings.Split(strings.TrimPrefix(path.Dir(vmPath), area), "/")
	at := area
	for _, part := range rest {
		if part == "" {
			continue
		}
		at += "/" + part
		real, err := r.Paths.Resolve(at)
		if err != nil {
			return err
		}
		info, err := os.Lstat(real)
		if err != nil {
			return nil // missing from here on: nothing below can be a link
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return protocol.Errf(protocol.CodeForbidden, "%s is a symbolic link, which the path %q can't pass through.", at, vmPath)
		}
	}
	return nil
}

// prepare checks a path and answers its area and real path. A change (write) may not name the area
// itself, nor a read-only granted folder where the mapper knows of them.
func (r *RootFiles) prepare(vmPath string, write bool) (area, real string, err error) {
	if area, err = r.check(vmPath, !write); err != nil {
		return "", "", err
	}
	if err = r.noLinkedFolders(vmPath, area); err != nil {
		return "", "", err
	}
	if w, ok := r.Paths.(WriteChecker); ok && write {
		if err = w.CheckWrite(vmPath); err != nil {
			return "", "", err
		}
	}
	real, err = r.resolve(vmPath, area)
	return area, real, err
}

// Exists says whether something is at the path, a dangling link included.
func (r *RootFiles) Exists(vmPath string) (bool, error) {
	_, real, err := r.prepare(vmPath, false)
	if err != nil {
		return false, err
	}
	_, err = os.Lstat(real)
	switch {
	case err == nil:
		return true, nil
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return false, nil
	default:
		return false, mapErr(err)
	}
}

// Move renames from to to, making to's missing folders first. Owners and modes stay as they are; it
// never replaces what is at to.
func (r *RootFiles) Move(from, to string) error {
	_, realFrom, err := r.prepare(from, true)
	if err != nil {
		return err
	}
	toArea, realTo, err := r.prepare(to, true)
	if err != nil {
		return err
	}
	if strings.HasPrefix(to, from+"/") {
		return protocol.Errf(protocol.CodeInvalidInput, "%q can't be moved into itself.", from)
	}
	if _, err := os.Lstat(realFrom); err != nil {
		return mapErr(err)
	}
	if _, err := os.Lstat(realTo); err == nil {
		return protocol.Errf(protocol.CodeInvalidInput, "%q already exists; it is never replaced.", to)
	} else if errors.Is(err, syscall.ENOTDIR) {
		return errFileInTheWay()
	} else if !errors.Is(err, fs.ErrNotExist) {
		return mapErr(err)
	}
	if err := r.makeFolders(filepath.Dir(realTo)); err != nil {
		return err
	}
	// Made folders are real folders, but check again in case a link appeared meanwhile.
	if err := r.noLinkedFolders(to, toArea); err != nil {
		return err
	}
	if err := os.Rename(realFrom, realTo); err != nil {
		if errors.Is(err, syscall.EXDEV) {
			return protocol.Errf(protocol.CodeInvalidInput, "%q and %q are on different file systems.", from, to)
		}
		return mapErr(err)
	}
	return nil
}

// makeFolders makes dir and the folders above it that are missing, each with the owner and mode of
// the folder it is made in (so one in a member's home is theirs, and one in /work shared).
func (r *RootFiles) makeFolders(dir string) error {
	var missing []string
	at := dir
	var info fs.FileInfo
	for {
		i, err := os.Lstat(at)
		if err == nil {
			if !i.IsDir() {
				return errFileInTheWay()
			}
			info = i
			break
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return mapErr(err)
		}
		parent := filepath.Dir(at)
		if parent == at {
			return mapErr(err)
		}
		missing = append(missing, at)
		at = parent
	}
	hdr, err := tar.FileInfoHeader(info, "")
	if err != nil {
		return err
	}
	mode := info.Mode() & (fs.ModePerm | fs.ModeSetgid | fs.ModeSticky)
	for i := len(missing) - 1; i >= 0; i-- {
		d := missing[i]
		if err := os.Mkdir(d, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
			return mapErr(err)
		}
		if r.Chown != nil {
			if err := r.Chown(d, hdr.Uid, hdr.Gid); err != nil {
				return mapErr(err)
			}
		}
		if err := os.Chmod(d, mode); err != nil {
			return mapErr(err)
		}
	}
	return nil
}

// Remove removes the path and everything in it; a link is removed, never followed. Nothing there is
// not an error.
func (r *RootFiles) Remove(vmPath string) error {
	_, real, err := r.prepare(vmPath, true)
	if err != nil {
		return err
	}
	return mapErr(os.RemoveAll(real))
}

func errFileInTheWay() error {
	return protocol.Errf(protocol.CodeInvalidInput, "a file is in the way of the folder to move into.")
}
