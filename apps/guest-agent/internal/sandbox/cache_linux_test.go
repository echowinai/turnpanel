//go:build linux

package sandbox

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReclaimColdCache(t *testing.T) {
	for _, tc := range []struct {
		name  string
		stats string
		want  string
	}{
		{"below target", "anon 4294967296\nactive_file 2147483648\ninactive_file 134217728\n", ""},
		{"above target", "inactive_file 536870912\n", "268435456"},
		{"bounded batch", "inactive_file 4294967296\n", "1073741824"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "memory.stat"), []byte(tc.stats), 0600); err != nil {
				t.Fatal(err)
			}
			reclaim := filepath.Join(dir, "memory.reclaim")
			if err := os.WriteFile(reclaim, nil, 0600); err != nil {
				t.Fatal(err)
			}
			if err := reclaimColdCache(dir); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(reclaim)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.want {
				t.Fatalf("reclaim request = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestHostMemoryPressure(t *testing.T) {
	for _, tc := range []struct {
		stats string
		want  bool
	}{
		{"some avg10=0.00 avg60=0.30 avg300=1.00 total=5000\n", false},
		{"some avg10=0.99 avg60=0.00 avg300=0.00 total=5000\n", false},
		{"some avg10=1.00 avg60=0.00 avg300=0.00 total=5000\n", true},
		{"full avg10=2.00 avg60=0.00 avg300=0.00 total=5000\n", false},
		{"some avg10=invalid\n", false},
		{"", false},
	} {
		if got := hostMemoryPressure(tc.stats); got != tc.want {
			t.Errorf("hostMemoryPressure(%q) = %t, want %t", tc.stats, got, tc.want)
		}
	}
}
