package system

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestApkAddCommandValidatesNames(t *testing.T) {
	argv, err := ApkAddCommand([]string{"build-base", "postgresql16-client", "ffmpeg=6.1.1-r0", "libstdc++"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(argv[:3], " ") != "apk add --no-cache" || len(argv) != 7 {
		t.Fatalf("argv %v", argv)
	}
	for _, bad := range []string{"", "--allow-untrusted", "-X", "a b", "a;b", "$(id)", "x=1 y"} {
		if _, err := ApkAddCommand([]string{"ok", bad}); err == nil {
			t.Errorf("%q should be refused", bad)
		}
	}
	if _, err := ApkAddCommand(nil); err == nil {
		t.Error("empty list should be refused")
	}
}

func TestCPUPercentIsClamped(t *testing.T) {
	if p := cpuPercent(cpuTimes{0, 0}, cpuTimes{50, 100}); p != 50 {
		t.Fatalf("%v", p)
	}
	if cpuPercent(cpuTimes{10, 10}, cpuTimes{10, 10}) != 0 {
		t.Fatal("no elapsed time should be 0")
	}
}

func TestStatusHasCoresAndDisk(t *testing.T) {
	s := (&Sampler{DiskPath: t.TempDir()}).Status()
	if s.CPU.Cores < 1 {
		t.Fatal("cores")
	}
}

func TestAContainerReadsItsOwnCgroup(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("memory.max", "536870912\n")
	write("memory.current", "134217728\n")
	write("cpu.max", "200000 100000\n")
	write("cpu.stat", "usage_usec 1000000\nuser_usec 800000\n")
	if m, ok := cgroupMemory(dir); !ok || m.Used != 134217728 || m.Total != 536870912 {
		t.Errorf("memory: %+v %v", m, ok)
	}
	t0 := time.UnixMicro(10_000_000)
	cores, first, ok := cgroupCPU(dir, t0)
	if !ok || cores != 2 {
		t.Fatalf("cores %d %v", cores, ok)
	}
	// One second later the container used one core's second of its two: half.
	write("cpu.stat", "usage_usec 2000000\n")
	_, second, _ := cgroupCPU(dir, t0.Add(time.Second))
	if p := cpuPercent(first, second); p < 49 || p > 51 {
		t.Errorf("percent = %v, want 50", p)
	}
	write("memory.max", "max\n")
	if _, ok := cgroupMemory(dir); ok {
		t.Error("no limit means /proc's figures")
	}
	if _, ok := cgroupOOMKills(dir); ok {
		t.Error("no memory.events means no count")
	}
	write("memory.events", "low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n")
	if n, ok := cgroupOOMKills(dir); !ok || n != 2 {
		t.Errorf("oom kills = %d %v, want 2", n, ok)
	}
	s := &Sampler{Cgroup: dir}
	if st := s.Status(); st.OOMKills == nil || *st.OOMKills != 2 {
		t.Errorf("status oom kills = %v, want the cgroup's 2", st.OOMKills)
	}
}

func TestCounterReadsOnlyItsOwnLine(t *testing.T) {
	vmstat := "pgfault 991\noom_kill_extra 7\noom_kill 4\n"
	if n, ok := counter(vmstat, "oom_kill"); !ok || n != 4 {
		t.Errorf("oom_kill = %d %v, want 4", n, ok)
	}
	if _, ok := counter("pgfault 1\n", "oom_kill"); ok {
		t.Error("a missing line is no count")
	}
	if _, ok := counter("oom_kill many\n", "oom_kill"); ok {
		t.Error("a value that isn't a number is no count")
	}
}

func TestSpecsCollectedAndCached(t *testing.T) {
	s := &Sampler{}
	first := s.Status()
	if first.Specs.Processor == "" || first.Specs.Architecture == "" || first.Specs.HostCores < 1 || first.Specs.OS == "" {
		t.Fatalf("missing machine identity: %+v", first.Specs)
	}
	s.specs.Processor = "Cached fixture processor"
	second := s.Status()
	if second.Specs.Processor != "Cached fixture processor" {
		t.Fatal("identity was collected again")
	}
	if second.CPU.Cores < 1 {
		t.Fatal("missing allocated cores")
	}
	fresh := (&Sampler{}).Status()
	if fresh.Specs.Processor == second.Specs.Processor {
		t.Fatal("restart reused previous sampler identity")
	}
}

func TestOSProperty(t *testing.T) {
	if got := property("NAME=Example\nPRETTY_NAME=\"Fixture Linux 3\"\n", "PRETTY_NAME"); got != "Fixture Linux 3" {
		t.Fatal(got)
	}
	if got := property("NAME=Example", "PRETTY_NAME"); got != "" {
		t.Fatal(got)
	}
}

func TestProcessorName(t *testing.T) {
	for _, tt := range []struct{ info, want string }{
		{"model name : Fixture Processor 9000\n", "Fixture Processor 9000"},
		{"Hardware : Fixture ARM Processor\n", "Fixture ARM Processor"},
		{"CPU implementer : 0xff\nCPU part : 0xabc\n", "ARM CPU (implementer 0xff, part 0xabc; model not reported)"},
		{"", "Unknown processor"},
	} {
		if got := processorName(tt.info); got != tt.want {
			t.Fatalf("got %q, want %q", got, tt.want)
		}
	}
}
