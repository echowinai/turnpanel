package sandbox

// The seccomp filter every container runs under (space-runtime.md section 9.2, item 7): the calls a
// container never needs and kernel exploits favour are refused with EPERM, making a further user namespace
// is refused, and clone3 answers ENOSYS so C libraries and Go fall back to clone, whose flags a filter can
// see. Everything else is allowed. The program is plain classic BPF, built here so the helper needs no
// libseccomp.

// Instr is one classic BPF instruction (struct sock_filter).
type Instr struct {
	Code uint16
	Jt   uint8
	Jf   uint8
	K    uint32
}

const (
	bpfLd   = 0x00
	bpfJmp  = 0x05
	bpfRet  = 0x06
	bpfW    = 0x00
	bpfAbs  = 0x20
	bpfJeq  = 0x10
	bpfJge  = 0x30
	bpfJset = 0x40
	bpfK    = 0x00

	retAllow = 0x7fff0000
	retErrno = 0x00050000
	ePerm    = 1
	eNoSys   = 38

	cloneNewUser = 0x10000000
	x32Bit       = 0x40000000

	// struct seccomp_data: nr at 0, arch at 4, args[0] at 16 (its low 32 bits on little-endian machines).
	offNr   = 0
	offArch = 4
	offArg0 = 16
)

// Arch is what the filter needs to know about the machine it runs on.
type Arch struct {
	Audit uint32
	// Denied are the system call numbers refused with EPERM.
	Denied         []uint32
	Clone, Unshare uint32
	Clone3         uint32
	// X32 refuses the x32 ABI's calls (numbers with bit 30 set), which would otherwise bypass the list.
	X32 bool
}

type label int

const (
	toAllow label = iota + 1
	toPerm
	toNoSys
	toFlags
)

type step struct {
	in    Instr
	jt    label // resolved to a relative jump when not zero
	jf    label
	label label // this instruction is the target of the label
}

// Filter builds the program for an architecture.
func Filter(a Arch) []Instr {
	var p []step
	add := func(s step) { p = append(p, s) }
	jeq := func(k uint32, onTrue label) {
		add(step{in: Instr{Code: bpfJmp | bpfJeq | bpfK, K: k}, jt: onTrue})
	}

	add(step{in: Instr{Code: bpfLd | bpfW | bpfAbs, K: offArch}})
	// Another architecture's calls (a 32-bit program on a 64-bit kernel) have other numbers: refuse them all.
	add(step{in: Instr{Code: bpfJmp | bpfJeq | bpfK, K: a.Audit}, jf: toPerm})
	add(step{in: Instr{Code: bpfLd | bpfW | bpfAbs, K: offNr}})
	if a.X32 {
		add(step{in: Instr{Code: bpfJmp | bpfJge | bpfK, K: x32Bit}, jt: toPerm})
	}
	for _, nr := range a.Denied {
		jeq(nr, toPerm)
	}
	jeq(a.Clone3, toNoSys)
	jeq(a.Clone, toFlags)
	jeq(a.Unshare, toFlags)
	add(step{in: Instr{Code: bpfRet | bpfK, K: retAllow}, label: toAllow})
	add(step{in: Instr{Code: bpfLd | bpfW | bpfAbs, K: offArg0}, label: toFlags})
	add(step{in: Instr{Code: bpfJmp | bpfJset | bpfK, K: cloneNewUser}, jt: toPerm})
	add(step{in: Instr{Code: bpfRet | bpfK, K: retAllow}})
	add(step{in: Instr{Code: bpfRet | bpfK, K: retErrno | ePerm}, label: toPerm})
	add(step{in: Instr{Code: bpfRet | bpfK, K: retErrno | eNoSys}, label: toNoSys})

	at := map[label]int{}
	for i, s := range p {
		if s.label != 0 {
			at[s.label] = i
		}
	}
	out := make([]Instr, len(p))
	for i, s := range p {
		in := s.in
		// A jump counts from the instruction after it, and only forward.
		if s.jt != 0 {
			in.Jt = uint8(at[s.jt] - i - 1)
		}
		if s.jf != 0 {
			in.Jf = uint8(at[s.jf] - i - 1)
		}
		out[i] = in
	}
	return out
}

// Evaluate interprets a program on one call, for tests: the verdict for a call number and its first argument.
func Evaluate(prog []Instr, arch, nr uint32, arg0 uint32) uint32 {
	var acc uint32
	for pc := 0; pc < len(prog); pc++ {
		in := prog[pc]
		switch in.Code {
		case bpfLd | bpfW | bpfAbs:
			switch in.K {
			case offArch:
				acc = arch
			case offNr:
				acc = nr
			case offArg0:
				acc = arg0
			}
		case bpfRet | bpfK:
			return in.K
		default:
			var taken bool
			switch in.Code {
			case bpfJmp | bpfJeq | bpfK:
				taken = acc == in.K
			case bpfJmp | bpfJge | bpfK:
				taken = acc >= in.K
			case bpfJmp | bpfJset | bpfK:
				taken = acc&in.K != 0
			}
			if taken {
				pc += int(in.Jt)
			} else {
				pc += int(in.Jf)
			}
		}
	}
	return 0
}
