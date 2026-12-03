package sandbox

// Unavailable is a missing piece of the machine that keeps containers from running, with the reason the
// server reports (space-runtime.md section 9.5).
type Unavailable struct {
	Reason string
	Msg    string
}

func (u *Unavailable) Error() string { return u.Msg }
