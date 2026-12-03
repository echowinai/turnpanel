package sandbox

// x86-64 (arch/x86/entry/syscalls/syscall_64.tbl).
var HostArch = Arch{
	Audit: 0xc000003e,
	Denied: []uint32{
		250, 248, 249, // keyctl, add_key, request_key
		321, 298, 323, // bpf, perf_event_open, userfaultfd
		246, 320, // kexec_load, kexec_file_load
		175, 313, 176, // init_module, finit_module, delete_module
		304, 303, // open_by_handle_at, name_to_handle_at
		172, 173, // iopl, ioperm
		167, 168, 163, 179, // swapon, swapoff, acct, quotactl
		164, 227, 305, 159, // settimeofday, clock_settime, clock_adjtime, adjtimex
	},
	Clone: 56, Unshare: 272, Clone3: 435,
	X32: true,
}

// seccompSyscall is seccomp(2).
const seccompSyscall = 317
