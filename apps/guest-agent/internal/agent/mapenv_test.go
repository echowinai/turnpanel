package agent

// mapEnv is an environment for tests, on every platform (agent_test.go is Unix only, envapply_test.go isn't).
type mapEnv map[string]string

func (m mapEnv) Get(k string) string { return m[k] }
func (m mapEnv) Unset(k string)      { delete(m, k) }
