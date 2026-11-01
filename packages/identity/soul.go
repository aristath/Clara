package identity

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"syscall"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	"path/filepath"
)

func ReadSoul(dir string, version int64) (*Revision, error) {
	folder := soulPath(dir, version)
	text, err := readText(filepath.Join(folder, "manifest.json"), "SOUL modules and manifests must be regular files")
	if err != nil {
		return nil, err
	}
	var manifest struct {
		Version   float64  `json:"version"`
		UpdatedAt *float64 `json:"updatedAt"`
		Modules   map[string]struct {
			SHA string `json:"sha256"`
		} `json:"modules"`
		Compositions any `json:"compositions"`
	}
	if err := json.Unmarshal([]byte(text), &manifest); err != nil {
		return nil, err
	}
	if manifest.Version != float64(version) || manifest.UpdatedAt == nil || !validNumber(*manifest.UpdatedAt) {
		return nil, errors.New("SOUL revision metadata is damaged")
	}
	modules := map[string]any{}
	for name := range manifest.Modules {
		modules[name] = ""
	}
	d, err := Validate(map[string]any{"modules": modules, "compositions": manifest.Compositions})
	if err != nil {
		return nil, err
	}
	for name := range d.Modules {
		content, err := readText(filepath.Join(folder, name), "SOUL modules and manifests must be regular files")
		if err != nil {
			return nil, err
		}
		if records.Digest(content) != manifest.Modules[name].SHA {
			return nil, fmt.Errorf("SOUL module %s is incomplete or damaged", name)
		}
		d.Modules[name] = content
	}
	return &Revision{Version: version, UpdatedAt: int64(*manifest.UpdatedAt), Content: d.Compose("chat"), SoulDefinition: d}, nil
}

func WriteSoul(dir string, r *Revision) (bool, error) {
	if r.Version < 1 || r.Version > 9007199254740991 || r.UpdatedAt < 0 || r.UpdatedAt > 9007199254740991 {
		return false, errors.New("Invalid SOUL revision")
	}
	d, err := Validate(r.SoulDefinition)
	if err != nil {
		return false, err
	}
	r.SoulDefinition = d
	r.Content = d.Compose("chat")
	for _, path := range []string{soulPath(dir, r.Version), revisionPath(dir, r.Version)} {
		exists, err := storage.Exists(path)
		if err != nil {
			return false, err
		}
		if exists {
			return false, &os.PathError{Op: "publish", Path: path, Err: syscall.EEXIST}
		}
	}
	files := map[string][]byte{}
	modules := map[string]any{}
	for name, content := range d.Modules {
		files[name] = []byte(j.UTF8(content))
		modules[name] = map[string]string{"sha256": records.Digest(content)}
	}
	// Keep the existing manifest field order and readable two-space formatting.
	manifest := struct {
		Version      int64          `json:"version"`
		UpdatedAt    int64          `json:"updatedAt"`
		Modules      map[string]any `json:"modules"`
		Compositions struct {
			Chat         []string `json:"chat"`
			Subconscious []string `json:"subconscious"`
			Autonomy     []string `json:"autonomy"`
		} `json:"compositions"`
	}{Version: r.Version, UpdatedAt: r.UpdatedAt, Modules: modules}
	manifest.Compositions.Chat = d.Compositions["chat"]
	manifest.Compositions.Subconscious = d.Compositions["subconscious"]
	manifest.Compositions.Autonomy = d.Compositions["autonomy"]
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return false, err
	}
	files["manifest.json"] = append(data, '\n')
	return storage.PublishDirectory(soulPath(dir, r.Version), files)
}
