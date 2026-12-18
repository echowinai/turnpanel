package vmsetup

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// SharedSkip are the folders sharing leaves alone at any depth: `.system` (TurnPanel's protected
// folder) and `node_modules`, which the server installs into app projects and is never edited by hand.
var SharedSkip = map[string]bool{".system": true, "node_modules": true}

// ACLRoots are the shared folders whose folders also get the shared default ACL (aclEntries): /work is on the
// data disk, whose file system keeps POSIX ACLs. /space is virtio-fs, which doesn't carry them. A variable so
// tests can point it at a folder of their own.
var ACLRoots = []string{"/work"}

// aclApplies says whether path is in one of ACLRoots.
func aclApplies(path string) bool {
	for _, r := range ACLRoots {
		if path == r || strings.HasPrefix(path, r+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// ShareTree gives everything under root (not root itself) to the shared group, group-writable, so every
// member and the space-runner can change what any of them, or the server, made there (guest-agent.md
// section 4); a folder in ACLRoots also gets the shared default ACL. Links are left alone and never followed,
// and so are the folders in skip. It carries on past entries it can't change and returns how many it changed
// and the first error. It is safe to run any number of times: what is already shared is left as it is.
func ShareTree(root string, gid int, skip map[string]bool) (int, error) {
	return shareTree(root, gid, skip, nil)
}
func shareTree(root string, gid int, skip map[string]bool, step func() error) (int, error) {
	changed := 0
	var first error
	note := func(err error) {
		if err != nil && first == nil {
			first = err
		}
	}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if step != nil {
			if e := step(); e != nil {
				return e
			}
		}
		if err != nil {
			note(err)
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if path == root {
			return nil
		}
		if d.IsDir() && skip[d.Name()] {
			return fs.SkipDir
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		did, err := shareEntry(path, gid)
		note(err)
		if did {
			changed++
		}
		return nil
	})
	note(err)
	return changed, first
}

// ShareFolder is ShareTree for a folder that was just filled (an unpacked migration, space-migration.md
// section 4): the folder itself is shared too, since it may be new.
func ShareFolder(root string, gid int, skip map[string]bool) (int, error) {
	return ShareFolderProgress(root, gid, skip, nil)
}

// ShareFolderProgress checks for cancellation at every entry.
func ShareFolderProgress(root string, gid int, skip map[string]bool, step func() error) (int, error) {
	info, err := os.Lstat(root)
	if err != nil {
		return 0, err
	}
	if !info.IsDir() || skip[filepath.Base(root)] {
		return 0, nil
	}
	did, err := shareEntry(root, gid)
	if err != nil {
		return 0, err
	}
	n, err := shareTree(root, gid, skip, step)
	if did {
		n++
	}
	return n, err
}
