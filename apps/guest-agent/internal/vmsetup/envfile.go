package vmsetup

import (
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
)

// EnvFile is /space/space.env.toml (base-image.md section 4).
type EnvFile struct {
	Version int
	// APK lists Alpine packages to install on top of the base image.
	APK []string
	// Harnesses maps a harness name to the version to install under /opt/harnesses.
	// TODO(harnesses): installing them is the harness adapters' job, not the agent's.
	Harnesses map[string]string
	// SetupScript is a path inside /space, run as root after the packages.
	SetupScript string
}

var packageName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]*([=~][A-Za-z0-9._+~-]+)?$`)

// ParseEnvFile reads the small TOML subset the file uses: comments, [tables],
// and `key = "string"`, `key = 123` and `key = ["a", "b"]` (also across lines).
func ParseEnvFile(text string) (EnvFile, error) {
	f := EnvFile{Harnesses: map[string]string{}}
	table := ""
	lines := strings.Split(text, "\n")
	for i := 0; i < len(lines); i++ {
		line := strings.TrimSpace(stripComment(lines[i]))
		if line == "" {
			continue
		}
		where := func(msg string, a ...any) error {
			return fmt.Errorf("space.env.toml line %d: %s", i+1, fmt.Sprintf(msg, a...))
		}
		if strings.HasPrefix(line, "[") {
			if !strings.HasSuffix(line, "]") || strings.HasPrefix(line, "[[") {
				return f, where("%q is not a table header like [packages]", line)
			}
			table = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			return f, where("expected key = value, got %q", line)
		}
		key = strings.Trim(strings.TrimSpace(key), `"`)
		val = strings.TrimSpace(val)
		// An array may continue on the next lines until its closing bracket.
		for strings.HasPrefix(val, "[") && !strings.HasSuffix(val, "]") {
			i++
			if i >= len(lines) {
				return f, where("the array for %q is never closed", key)
			}
			val += " " + strings.TrimSpace(stripComment(lines[i]))
		}
		switch {
		case table == "" && key == "version":
			n, err := strconv.Atoi(val)
			if err != nil || n != 1 {
				return f, where("version must be 1, got %s", val)
			}
			f.Version = n
		case table == "packages" && key == "apk":
			list, err := parseStringArray(val)
			if err != nil {
				return f, where("packages.apk: %v", err)
			}
			for _, p := range list {
				if !packageName.MatchString(p) {
					return f, where("%q is not a valid package name", p)
				}
			}
			f.APK = list
		case table == "harnesses":
			s, err := parseString(val)
			if err != nil {
				return f, where("harnesses.%s: %v", key, err)
			}
			f.Harnesses[key] = s
		case table == "setup" && key == "script":
			s, err := parseString(val)
			if err != nil {
				return f, where("setup.script: %v", err)
			}
			f.SetupScript = s
		default:
			// Unknown keys are kept out of the way rather than failing a boot: a newer
			// server may write fields this agent does not know.
		}
	}
	return f, nil
}

var safeScriptPath = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

// SetupScriptPath returns the absolute path of the setup script inside the
// space folder, or an error if it would leave it.
func (f EnvFile) SetupScriptPath(spaceDir string) (string, error) {
	if f.SetupScript == "" {
		return "", nil
	}
	rel := path.Clean(f.SetupScript)
	if path.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, "../") || !safeScriptPath.MatchString(rel) {
		return "", fmt.Errorf("setup.script %q must be a plain path inside the space folder", f.SetupScript)
	}
	return path.Join(spaceDir, rel), nil
}

func stripComment(s string) string {
	inStr := false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '"':
			inStr = !inStr
		case '#':
			if !inStr {
				return s[:i]
			}
		}
	}
	return s
}

func parseString(v string) (string, error) {
	s, err := strconv.Unquote(v)
	if err != nil || !strings.HasPrefix(v, `"`) {
		return "", fmt.Errorf("expected a quoted string, got %s", v)
	}
	return s, nil
}

func parseStringArray(v string) ([]string, error) {
	if !strings.HasPrefix(v, "[") || !strings.HasSuffix(v, "]") {
		return nil, fmt.Errorf("expected a list like [\"a\", \"b\"], got %s", v)
	}
	inner := strings.TrimSpace(v[1 : len(v)-1])
	var out []string
	for inner != "" {
		inner = strings.TrimLeft(inner, " \t,")
		if inner == "" {
			break
		}
		if inner[0] != '"' {
			return nil, fmt.Errorf("expected a quoted string in the list near %q", inner)
		}
		end := 1
		for end < len(inner) && (inner[end] != '"' || inner[end-1] == '\\') {
			end++
		}
		if end >= len(inner) {
			return nil, fmt.Errorf("an unterminated string in the list")
		}
		s, err := strconv.Unquote(inner[:end+1])
		if err != nil {
			return nil, err
		}
		out = append(out, s)
		inner = inner[end+1:]
	}
	return out, nil
}
