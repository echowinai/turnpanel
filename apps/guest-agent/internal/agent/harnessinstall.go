package agent

import (
	"path"
	"regexp"
	"strings"

	"github.com/echowinai/turnpanel/apps/guest-agent/internal/protocol"
)

// Harness installs run as root because /opt/harnesses is root-owned, but the agent never runs a command a caller
// names. The caller says which of TurnPanel's own install recipes to run and with what package, version or
// address; the agent checks each against a strict shape and builds the command itself (guest-agent.md section 3).

const harnessRoot = "/opt/harnesses"

// afterVendorScript runs once a vendor's installer is done: the image's helper that readies the glibc-built programs
// it left (base-image.md section 1). An older image has no helper and skips it.
const afterVendorScript = "if [ -x /usr/lib/turnpanel/glibc-programs ]; then /usr/lib/turnpanel/glibc-programs \"$1\"; fi\n"

// Stage in the same filesystem so npm never reads a previous architecture's tree or lockfile.
// Give this attempt its own cache, including the npm subprocess in OpenCode's postinstall.
const npmInstallScript = `set -e
target=$1
mkdir -p "${target%/*}"
stage=$(mktemp -d "${target}.install.XXXXXX")
cleanup() {
  if { [ -e "$stage/previous" ] || [ -L "$stage/previous" ]; } && [ ! -e "$target" ]; then
    mv "$stage/previous" "$target" || return
  fi
  rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
export npm_config_cache="$stage/cache"
export npm_config_logs_dir="$HOME/.npm/_logs"
npm install --prefix "$stage/prefix" --no-save --package-lock=false --include=optional "$2"
chmod -R a+rX "$stage/prefix"
if [ -e "$target" ] || [ -L "$target" ]; then
  mv "$target" "$stage/previous"
fi
mv "$stage/prefix" "$target"
`

// A vendor's script installs into the folder it is given as HOME, so it can't be staged elsewhere and moved in
// (Cursor's links its program by absolute path). It is downloaded whole first: piped into bash, a script that
// exits early closes the pipe and curl fails with exit 23. The previous install is moved aside, since some scripts
// (Antigravity's) do nothing when their program is already there, and put back if the new one fails.
const vendorInstallScript = `set -eo pipefail
target=$1
mkdir -p "${target%/*}"
stage=$(mktemp -d "${target}.install.XXXXXX")
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && { [ -e "$stage/previous" ] || [ -L "$stage/previous" ]; }; then
    rm -rf "$target"
    mv "$stage/previous" "$target"
  fi
  rm -rf "$stage"
  return "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
curl -fsSL "$2" -o "$stage/install.sh"
if [ -e "$target" ] || [ -L "$target" ]; then
  mv "$target" "$stage/previous"
fi
mkdir -p "$target"
bash "$stage/install.sh" ${3:+"$3"}
`

var (
	harnessID   = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	npmPackage  = regexp.MustCompile(`^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$`)
	npmVersion  = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$`)
	scriptURL   = regexp.MustCompile(`^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~%+-]*)*(\?[A-Za-z0-9._~%+=&-]*)?$`)
	allowedKind = map[string]bool{"npm": true, "vendor_script": true, "remove": true}
)

type harnessInstallParams struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Package string `json:"package"`
	Version string `json:"version"`
	URL     string `json:"url"`
}

// harnessInstallCommand returns the argv and environment for one install recipe, or refuses the parameters.
func harnessInstallCommand(p harnessInstallParams) ([]string, map[string]string, error) {
	if !harnessID.MatchString(p.ID) {
		return nil, nil, protocol.Errf(protocol.CodeInvalidInput, "%q is not a harness id. Use lower-case letters, digits and '-'.", p.ID)
	}
	if !allowedKind[p.Kind] {
		return nil, nil, protocol.Errf(protocol.CodeInvalidInput, "%q is not an install recipe. Use npm, vendor_script or remove.", p.Kind)
	}
	dir := path.Join(harnessRoot, p.ID)
	env := map[string]string{
		// These recipes run as root. Resolve system tools outside the space's executable folders.
		"PATH":                       "/usr/bin:/bin",
		"npm_config_update_notifier": "false",
		"npm_config_fund":            "false",
		"npm_config_audit":           "false",
		"CI":                         "1",
	}
	switch p.Kind {
	case "remove":
		return []string{"rm", "-rf", dir}, env, nil
	case "npm":
		if !npmPackage.MatchString(p.Package) || !npmVersion.MatchString(p.Version) {
			return nil, nil, protocol.Errf(protocol.CodeInvalidInput, "the npm package %q at %q is not a valid pinned package.", p.Package, p.Version)
		}
		return []string{"/bin/sh", "-c", npmInstallScript, "sh", dir, p.Package + "@" + p.Version}, env, nil
	default: // vendor_script
		if !scriptURL.MatchString(p.URL) || strings.Contains(p.URL, "..") {
			return nil, nil, protocol.Errf(protocol.CodeInvalidInput, "%q is not an https address the install script can come from.", p.URL)
		}
		env["HOME"] = dir
		script := vendorInstallScript + afterVendorScript + "chmod -R a+rX \"$1\"\n"
		if p.Version == "" {
			return []string{"/bin/bash", "-c", script, "bash", dir, p.URL}, env, nil
		}
		// A script that takes the version to install as its first argument (Grok's).
		if !npmVersion.MatchString(p.Version) {
			return nil, nil, protocol.Errf(protocol.CodeInvalidInput, "%q is not a version the install script can be given.", p.Version)
		}
		return []string{"/bin/bash", "-c", script, "bash", dir, p.URL, p.Version}, env, nil
	}
}
