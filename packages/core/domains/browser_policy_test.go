package domains

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestBrowserDeviceNormalizationUsesNativePolicyWithoutPublication(t *testing.T) {
	calls := 0
	h := settingsApplication(t, func(context.Context, string, string, any) (any, error) { calls++; return nil, nil })
	input := j.New("contextSize", "12.9", "recentHistoryPercent", "1.25", "activityHeartbeatMs", "5",
		"reasoningLevels", []any{"quick", "deep"}, "defaultReasoningEffort", "retired",
		"toolPermissions", j.New("profiles", j.New("chat", j.New("default", "deny", "tools", j.New("read_file", "allow")))),
		"toolIntentGuard", j.New("preTurnPhrases", []any{"  Read   notes  ", "read notes"}),
		"autonomy", j.New("generic", j.New("enabled", false, "intervalMs", "5.9", "minIdleMs", "-2")))
	r := httptest.NewRequest("POST", "/api/settings/device/normalize", bytes.NewReader(j.Encode(input)))
	status, value, err := h.settingsRoute(r, "user-1")
	if err != nil || status != 200 {
		t.Fatal(status, err)
	}
	result := objectValue(value)
	if result.Get("contextSize") != float64(12) || result.Get("recentHistoryPercent") != float64(1.25) || result.Get("activityHeartbeatMs") != float64(100) || result.Get("defaultReasoningEffort") != "quick" {
		t.Fatal("browser numbers/defaults diverged from native settings", string(j.Encode(result)))
	}
	if permissions := objectValue(objectValue(result.Get("toolPermissions")).Get("profiles")); objectValue(permissions.Get("chat")).Get("default") != "deny" || permissions.Get("inner_thought") == nil {
		t.Fatal("native permissions missing", permissions)
	}
	generic := objectValue(objectValue(result.Get("autonomy")).Get("generic"))
	if generic.Get("intervalMs") != float64(1000) || generic.Get("minIdleMs") != float64(0) {
		t.Fatal("native autonomy lost numeric representations", string(j.Encode(generic)))
	}
	phrases := values(objectValue(result.Get("toolIntentGuard")).Get("preTurnPhrases"))
	if len(phrases) != 1 || phrases[0] != "Read notes" {
		t.Fatal("native phrase normalization missing", phrases)
	}
	if _, err := os.Stat(filepath.Join(h.root, "shared/settings.json")); !os.IsNotExist(err) {
		t.Fatal("normalization published or initialized settings", err)
	}
	if calls != 0 {
		t.Fatal("normalization started an application effect", calls)
	}
	invalid := httptest.NewRequest("POST", "/api/settings/device/normalize", strings.NewReader("[]"))
	if _, _, err := h.settingsRoute(invalid, "user-1"); err == nil {
		t.Fatal("an unreadable draft became default settings")
	}
	input.Set("presenceContextMessages", float64(-1))
	r = httptest.NewRequest("POST", "/api/settings/device/normalize", bytes.NewReader(j.Encode(input)))
	status, value, err = h.settingsRoute(r, "user-1")
	if err != nil || status != 200 || objectValue(value).Get("presenceContextMessages") != float64(-1) {
		t.Fatal("normalization discarded an invalid draft before its save could report the error", status, err)
	}
	if checked := h.setting("user-1", "validate-device", value); checked.Get("error") == nil {
		t.Fatal("the authoritative save validator accepted an invalid draft")
	}
}

func TestBrowserSoundValidationDoesNotStartAudioOrPublishDraft(t *testing.T) {
	f := nativeSoundFixture(t)
	response := f.request(t, "GET", "/api/audio/sounds", "user-1", nil)
	parsed, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	catalog := objectValue(parsed)
	path := filepath.Join(f.h.root, "users/user-1/sound-library.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	starts := soundStarts(t, f)
	for _, sequence := range []string{"laugh pause-10ms", "missing"} {
		response = f.request(t, "POST", "/api/audio/sounds/validate", "user-1", j.New("sequence", sequence, "catalog", catalog))
		if sequence == "missing" && response.Code != 400 {
			t.Fatal("unknown sound accepted", response.Code, response.Body.String())
		}
		if sequence != "missing" && response.Code != 200 {
			t.Fatal(response.Code, response.Body.String())
		}
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) || soundStarts(t, f) != starts {
		t.Fatal("validation changed canonical sound state or started playback", err)
	}
}

func TestBrowserSoundSaveConfirmationUsesCanonicalOwnerAndRetainsUnavailableSources(t *testing.T) {
	f := nativeSoundFixture(t)
	response := f.request(t, "GET", "/api/audio/sounds", "user-1", nil)
	value, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	input := objectValue(value)
	first := objectValue(values(input.Get("recordings"))[0])
	first.Set("name", "  "+stringValue(first.Get("name"))+" ")
	response = f.request(t, "PUT", "/api/audio/sounds", "user-1", input)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	path := filepath.Join(f.h.root, "users/user-1/sound-library.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	starts := soundStarts(t, f)
	confirm := func(want bool) {
		t.Helper()
		response = f.request(t, "POST", "/api/audio/sounds/confirm", "user-1", input)
		value, err := j.Decode(response.Body.Bytes())
		if response.Code != 200 || err != nil || objectValue(value).Get("matched") != want {
			t.Fatal(response.Code, err, response.Body.String())
		}
	}
	confirm(true)
	first.Set("enabled", first.Get("enabled") != true)
	confirm(false)
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) || soundStarts(t, f) != starts {
		t.Fatal("confirmation changed canonical data or played audio", err)
	}
	moved := path + ".unavailable"
	if err := os.Rename(path, moved); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(moved, path)
	response = f.request(t, "POST", "/api/audio/sounds/confirm", "user-1", input)
	if response.Code != 503 {
		t.Fatal("unavailable source became a comparison result", response.Code, response.Body.String())
	}
}
