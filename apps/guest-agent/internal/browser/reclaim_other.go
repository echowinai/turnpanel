//go:build !linux

package browser

// VM browsers run on Linux. Host browsers are managed by the server.
func (m *Manager) reclaimBrowser() error { return nil }
