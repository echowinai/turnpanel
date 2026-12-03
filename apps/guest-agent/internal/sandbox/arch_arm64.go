package sandbox

// AArch64 (include/uapi/asm-generic/unistd.h). It has no iopl or ioperm.
var HostArch = Arch{
	Audit: 0xc00000b7,
	Denied: []uint32{
		219, 217, 218, // keyctl, add_key, request_key
		280, 241, 282, // bpf, perf_event_open, userfaultfd
		104, 294, // kexec_load, kexec_file_load
		105, 273, 106, // init_module, finit_module, delete_module
		265, 264, // open_by_handle_at, name_to_handle_at
		224, 225, 89, 60, // swapon, swapoff, acct, quotactl
		170, 112, 266, 171, // settimeofday, clock_settime, clock_adjtime, adjtimex
	},
	Clone: 220, Unshare: 97, Clone3: 435,
}

// seccompSyscall is seccomp(2).
const seccompSyscall = 277
