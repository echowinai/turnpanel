package sandbox

import "testing"

func TestLimitsCapCPUAndMemory(t *testing.T) {
	got := Limits(2, 512)
	if got["cpu.max"] != "200000 100000" || got["cpu.weight"] != "200" || got["memory.max"] != "536870912" {
		t.Fatalf("limits = %v", got)
	}
}

func TestUncappedContainerGetsTheWholeMachine(t *testing.T) {
	cfg := Config{Vcpus: 2, MemoryMiB: 2048, Uncapped: true}
	got := Limits(capped(cfg, cfg.Vcpus), capped(cfg, cfg.MemoryMiB))
	if got["cpu.max"] != "max" || got["memory.max"] != "max" || got["cpu.weight"] != "100" {
		t.Fatalf("limits = %v", got)
	}
	// The process limit stays: it guards the host, not the space's size.
	if got["pids.max"] != "4096" {
		t.Fatalf("pids.max = %q", got["pids.max"])
	}
}
