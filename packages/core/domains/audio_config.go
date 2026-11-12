package domains

import (
	"path/filepath"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Audio uses the existing application files; the execution host freezes this
// configuration with the accepted effect rather than consulting a Node caller.
func (h *Handler) audioConfig() (*j.Object, error) {
	return readAudioConfiguration(h.root, h.appRoot)
}

func readAudioConfiguration(root, appRoot string) (*j.Object, error) {
	runtime, err := readMediaRuntime(appRoot)
	if err != nil {
		return nil, err
	}
	wake := stringValue(objectValue(runtime.Get("audio")).Get("wakeRoot"))
	if !filepath.IsAbs(wake) {
		wake = filepath.Join(filepath.Dir(root), wake)
	}
	media := objectValue(runtime.Get("media"))
	return j.New("appRoot", appRoot, "audioConfigPath", filepath.Join(appRoot, "data", "audio.json"),
		"wakeRoot", wake, "speechURL", objectValue(runtime.Get("services")).Get("ttsBaseUrl"),
		"speechTimeoutMs", media.Get("ttsTimeoutMs"), "ffmpeg", media.Get("ffmpeg")), nil
}

func (h *Handler) configureAudioEffect(user string, effect *j.Object) error {
	if effect.Get("kind") == "display-request" || effect.Get("kind") == "display-open" {
		effect.Set("appRoot", h.appRoot)
		return nil
	}
	if effect.Get("kind") == "sound" {
		return h.configureSoundEffect(user, effect)
	}
	config, err := h.audioConfig()
	if err != nil {
		return err
	}
	effect.Set("config", config)
	if effect.Get("kind") == "speech-playback" || effect.Get("kind") == "audio-playback" || effect.Get("kind") == "audio-capture" {
		settings := h.privateSettings(user, j.New("op", "load-device"))
		if settings.Has("error") {
			return conversations.JobStorageUnavailable(j.String(settings.Get("error")))
		}
		effect.Set("settings", settings.Get("result"))
	}
	return nil
}
