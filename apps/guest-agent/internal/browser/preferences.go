//go:build unix

package browser

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// suppressPrompts preserves site data and forces browser chrome out of the streamed viewport.
func (m *Manager) suppressPrompts() error {
	dir := filepath.Join(m.cfg.ProfileDir, "Default")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "Preferences")
	prefs := map[string]any{}
	data, err := os.ReadFile(path)
	if err == nil {
		if err = json.Unmarshal(data, &prefs); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	section := func(name string) map[string]any {
		s, ok := prefs[name].(map[string]any)
		if !ok {
			s = map[string]any{}
			prefs[name] = s
		}
		return s
	}
	prefs["credentials_enable_service"] = false
	profile := section("profile")
	profile["password_manager_enabled"] = false
	values, ok := profile["default_content_setting_values"].(map[string]any)
	if !ok {
		values = map[string]any{}
		profile["default_content_setting_values"] = values
	}
	for _, name := range []string{"notifications", "geolocation", "media_stream_mic", "media_stream_camera"} {
		values[name] = 2
	}
	section("autofill")["profile_enabled"] = false
	section("autofill")["credit_card_enabled"] = false
	section("translate")["enabled"] = false
	section("session")["restore_on_startup"] = 5
	profile["exit_type"] = "Normal"
	data, err = json.Marshal(prefs)
	if err != nil {
		return err
	}
	if err = os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	if err = m.own(dir); err != nil {
		return err
	}
	return m.own(path)
}
