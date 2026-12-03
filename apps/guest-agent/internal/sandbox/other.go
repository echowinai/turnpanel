//go:build !linux

package sandbox

import (
	"encoding/json"
	"fmt"
	"os"
)

// Main says containers need Linux: they are a Linux and TurnPanel Server feature (space-runtime.md section 9).
func Main(args []string) int {
	if len(args) == 1 && args[0] == "--probe" {
		b, _ := json.Marshal(map[string]any{"containers": false, "reason": "not_linux", "message": "Containers need Linux.", "limits": false})
		fmt.Println(string(b))
		return 0
	}
	fmt.Fprintln(os.Stderr, "turnpanel-sandbox: containers need Linux.")
	return 2
}
