package sandbox

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
)

// UsernsSpec is what `turnpanel-sandbox userns` does before it starts the program: bind folders or files into
// place inside its own mount namespace (nothing outside sees them) and change to a folder. Backups use it to
// lay a run's database copies and every space's folders out as the restore point holds them, then run restic
// there as root of the service account's user namespace, which reads and restores every member's files with
// their owners (backups.md section 2).
type UsernsSpec struct {
	Binds []Bind `json:"binds,omitempty"`
	Dir   string `json:"dir,omitempty"`
}

// Bind mounts Source at Target. Both are absolute; the mount point is made when it is missing.
type Bind struct {
	Source string `json:"source"`
	Target string `json:"target"`
}

// ParseUserns reads `[--bind <source>:<target>]... [--chdir <dir>] -- <program> [args...]`. A source holding a
// colon can't be named; the server makes every path it binds, under its own data folder, without one.
func ParseUserns(args []string) (UsernsSpec, []string, error) {
	var spec UsernsSpec
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--":
			argv := args[i+1:]
			if len(argv) == 0 {
				return spec, nil, fmt.Errorf("name the program to run after --")
			}
			return spec, argv, nil
		case a == "--bind" || a == "--chdir":
			if i+1 >= len(args) {
				return spec, nil, fmt.Errorf("%s needs a value", a)
			}
			i++
			v := args[i]
			if a == "--chdir" {
				if !filepath.IsAbs(v) {
					return spec, nil, fmt.Errorf("--chdir needs an absolute path, not %q", v)
				}
				spec.Dir = filepath.Clean(v)
				continue
			}
			src, dst, ok := strings.Cut(v, ":")
			if !ok || !filepath.IsAbs(src) || !filepath.IsAbs(dst) {
				return spec, nil, fmt.Errorf("--bind takes <source>:<target>, both absolute, not %q", v)
			}
			if filepath.Clean(dst) == "/" {
				return spec, nil, fmt.Errorf("--bind can't mount over /")
			}
			spec.Binds = append(spec.Binds, Bind{Source: filepath.Clean(src), Target: filepath.Clean(dst)})
		default:
			return spec, nil, fmt.Errorf("unknown option %q (the program comes after --)", a)
		}
	}
	return spec, nil, fmt.Errorf("name the program to run after --")
}

func (s UsernsSpec) encode() string {
	b, _ := json.Marshal(s)
	return string(b)
}

func decodeUserns(text string) (UsernsSpec, error) {
	var s UsernsSpec
	err := json.Unmarshal([]byte(text), &s)
	return s, err
}
