package system

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Specs are identity, not utilisation. A new sampler after restart reads them again.
type Specs struct {
	Processor    string `json:"processor"`
	Architecture string `json:"architecture"`
	HostCores    int    `json:"hostCores"`
	OS           string `json:"os"`
	Kernel       string `json:"kernel"`
	GPUs         []GPU  `json:"gpus"`
}
type GPU struct {
	Name        string `json:"name"`
	MemoryBytes uint64 `json:"memoryBytes,omitempty"`
}

func property(text, key string) string {
	for _, line := range strings.Split(text, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if ok && strings.TrimSpace(k) == key {
			return strings.Trim(strings.TrimSpace(v), "\"")
		}
	}
	return ""
}

// ARM guests sometimes expose only CPU identification registers, not a marketing model.
func processorName(info string) string {
	fields := map[string]string{}
	for _, line := range strings.Split(info, "\n") {
		key, value, ok := strings.Cut(line, ":")
		if ok && fields[strings.TrimSpace(key)] == "" {
			fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
		}
	}
	for _, key := range []string{"model name", "Hardware"} {
		if fields[key] != "" {
			return fields[key]
		}
	}
	if fields["CPU implementer"] != "" && fields["CPU part"] != "" {
		return "ARM CPU (implementer " + fields["CPU implementer"] + ", part " + fields["CPU part"] + "; model not reported)"
	}
	return "Unknown processor"
}

func collectSpecs() Specs {
	read := func(path string) string { b, _ := os.ReadFile(path); return strings.TrimSpace(string(b)) }
	s := Specs{Processor: "Unknown processor", Architecture: runtime.GOARCH, HostCores: runtime.NumCPU(), OS: runtime.GOOS, GPUs: []GPU{}}
	if s.Architecture == "amd64" {
		s.Architecture = "x64"
	}
	s.Processor = processorName(read("/proc/cpuinfo"))
	if name := property(read("/etc/os-release"), "PRETTY_NAME"); name != "" {
		s.OS = name
	}
	s.Kernel = read("/proc/sys/kernel/osrelease")
	if runtime.GOOS == "darwin" {
		if b, err := exec.Command("sysctl", "-n", "machdep.cpu.brand_string").Output(); err == nil {
			s.Processor = strings.TrimSpace(string(b))
		}
		if b, err := exec.Command("uname", "-r").Output(); err == nil {
			s.Kernel = strings.TrimSpace(string(b))
		}
	}
	// Vendor tooling supplies names and dedicated memory when available.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if b, err := exec.CommandContext(ctx, "nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits").Output(); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			fields := strings.Split(line, ",")
			if len(fields) != 2 || strings.TrimSpace(fields[0]) == "" {
				continue
			}
			mib, _ := strconv.ParseUint(strings.TrimSpace(fields[1]), 10, 64)
			s.GPUs = append(s.GPUs, GPU{Name: strings.TrimSpace(fields[0]), MemoryBytes: mib * 1024 * 1024})
		}
		if len(s.GPUs) > 0 {
			return s
		}
	}
	// DRM devices include passed-through virtio GPUs, without requiring a vendor utility.
	cards, _ := filepath.Glob("/sys/class/drm/card[0-9]*")
	for _, card := range cards {
		if strings.Contains(filepath.Base(card), "-") {
			continue
		}
		device := filepath.Join(card, "device")
		vendor, model := read(filepath.Join(device, "vendor")), read(filepath.Join(device, "device"))
		if vendor == "" || model == "" {
			continue
		}
		name := read(filepath.Join(device, "product_name"))
		if name == "" {
			if resolved, err := filepath.EvalSymlinks(device); err == nil {
				if b, err := exec.CommandContext(ctx, "lspci", "-s", filepath.Base(resolved)).Output(); err == nil {
					if _, description, ok := strings.Cut(strings.TrimSpace(string(b)), ": "); ok {
						name = description
					}
				}
			}
		}
		if name == "" {
			if vendor == "0x1af4" {
				name = "Virtio GPU"
			} else {
				name = "GPU " + vendor + ":" + model
			}
		}
		memory, _ := strconv.ParseUint(read(filepath.Join(device, "mem_info_vram_total")), 10, 64)
		s.GPUs = append(s.GPUs, GPU{Name: name, MemoryBytes: memory})
	}
	return s
}
