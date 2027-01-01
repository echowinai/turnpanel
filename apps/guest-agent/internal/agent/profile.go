package agent

import (
	"crypto/rand"
	"errors"
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
	"io"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
)

func importProfile(name string) (string, error) {
	if !strings.HasPrefix(name, "m-") || users.ValidateName(name) != nil {
		return "", errors.New("invalid desktop member")
	}
	member, err := user.Lookup(name)
	if err != nil {
		return "", err
	}
	uid, err := strconv.Atoi(member.Uid)
	if err != nil || uid <= 0 {
		return "", errors.New("invalid desktop uid")
	}
	gid, err := strconv.Atoi(member.Gid)
	if err != nil {
		return "", err
	}
	return copyProfile("/data", member.HomeDir, uid, gid)
}

// The source belonged to the entire space. Claim it once before copying any sign-in data.
func copyProfile(data, home string, uid, gid int) (string, error) {
	src := filepath.Join(data, "browser")
	info, err := os.Lstat(src)
	if os.IsNotExist(err) || err == nil && !info.IsDir() {
		return "missing", nil
	}
	if err != nil {
		return "", err
	}
	source, err := os.OpenRoot(src)
	if err != nil {
		return "", err
	}
	defer source.Close()
	if _, err := source.Stat("Local State"); os.IsNotExist(err) {
		return "missing", nil
	} else if err != nil {
		return "", err
	}
	claim := filepath.Join(data, ".desktop-browser-import")
	if err := os.Mkdir(claim, 0700); os.IsExist(err) {
		return "claimed", nil
	} else if err != nil {
		return "", err
	}
	committed := false
	defer func() {
		if !committed {
			os.Remove(claim)
		}
	}()
	member, err := os.OpenRoot(home)
	if err != nil {
		return "", err
	}
	defer member.Close()
	if err := member.Mkdir(".config", 0700); err == nil {
		if err := member.Lchown(".config", uid, gid); err != nil {
			return "", err
		}
	} else if !os.IsExist(err) {
		return "", err
	}
	config, err := member.OpenRoot(".config")
	if err != nil {
		return "", err
	}
	defer config.Close()
	if _, err := config.Lstat("chromium"); err == nil {
		return "existing", nil
	} else if !os.IsNotExist(err) {
		return "", err
	}
	tmp := ".import-" + rand.Text()
	if err := config.Mkdir(tmp, 0700); err != nil {
		return "", err
	}
	defer config.RemoveAll(tmp)
	dst, err := config.OpenRoot(tmp)
	if err != nil {
		return "", err
	}
	defer dst.Close()
	err = fs.WalkDir(source.FS(), ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || path == "." {
			return err
		}
		switch d.Name() {
		case "Cache", "Code Cache", "GPUCache", "ShaderCache", "Crashpad", ".pki", ".cache", "SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort":
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if err := dst.Mkdir(path, 0700); err != nil {
				return err
			}
			return dst.Lchown(path, uid, gid)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		in, err := source.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := dst.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, in)
		if err == nil {
			err = out.Chown(uid, gid)
		}
		closeErr := out.Close()
		return errors.Join(err, closeErr)
	})
	if err != nil {
		return "", err
	}
	if err := dst.Lchown(".", uid, gid); err != nil {
		return "", err
	}
	if err := config.Rename(tmp, "chromium"); err != nil {
		return "", err
	}
	committed = true
	return "imported", nil
}
