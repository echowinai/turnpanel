package sandbox

import (
	"fmt"
	"strconv"
	"strings"
)

// IDCount is how many ids a container maps besides root: 1 to 65535 inside, so every Linux user the guest
// agent makes for a member (guest-agent.md section 4) is a host uid of its own.
const IDCount = 65535

// IDMap is one line of uid_map or gid_map: Count ids from Inside map to Outside onwards.
type IDMap struct {
	Inside, Outside, Count uint32
}

// Mappings are root inside as the service account outside, then 1 to 65535 inside on the account's
// subordinate range.
func Mappings(self, subStart uint32) []IDMap {
	return []IDMap{{0, self, 1}, {1, subStart, IDCount}}
}

// FindSubIDs finds the service account's subordinate range in /etc/subuid or /etc/subgid, matched by name
// or by number, with room for IDCount ids. It returns false when there is none.
func FindSubIDs(file, user string, id uint32) (uint32, bool) {
	want := strconv.FormatUint(uint64(id), 10)
	for _, line := range strings.Split(file, "\n") {
		f := strings.Split(strings.TrimSpace(line), ":")
		if len(f) != 3 || (f[0] != user && f[0] != want) {
			continue
		}
		start, err1 := strconv.ParseUint(f[1], 10, 32)
		count, err2 := strconv.ParseUint(f[2], 10, 32)
		if err1 == nil && err2 == nil && count >= IDCount {
			return uint32(start), true
		}
	}
	return 0, false
}

// MapArgs are the arguments newuidmap and newgidmap take after the process id.
func MapArgs(m []IDMap) []string {
	var out []string
	for _, e := range m {
		out = append(out, fmt.Sprint(e.Inside), fmt.Sprint(e.Outside), fmt.Sprint(e.Count))
	}
	return out
}

// MapFile is what root writes to /proc/<pid>/uid_map itself, when the helper runs as root (tests in a VM).
func MapFile(m []IDMap) string {
	var b strings.Builder
	for _, e := range m {
		fmt.Fprintf(&b, "%d %d %d\n", e.Inside, e.Outside, e.Count)
	}
	return b.String()
}
