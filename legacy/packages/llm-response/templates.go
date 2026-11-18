package response

import (
	"crypto/sha256"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

func encodeComponent(value string) string {
	var out strings.Builder
	for _, b := range []byte(value) {
		if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.ContainsRune("-_.!~*'()", rune(b)) {
			out.WriteByte(b)
		} else {
			fmt.Fprintf(&out, "%%%02X", b)
		}
	}
	return out.String()
}
func TemplateFile(model, root string) (string, error) {
	if j.Trim(model) == "" || len(utf16.Encode([]rune(model))) > 512 {
		return "", fmt.Errorf("A model ID is required")
	}
	return filepath.Join(root, encodeComponent(model)+".jinja"), nil
}
func readTemplate(path string) (*string, error) {
	data, err := storage.ReadRegularFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	s := strings.ToValidUTF8(string(data), "\ufffd")
	return &s, nil
}
func ReadTemplate(model, root string) (*Object, error) {
	path, err := TemplateFile(model, root)
	if err != nil {
		return nil, err
	}
	active, err := readTemplate(path)
	if err != nil {
		return nil, err
	}
	disabled, err := readTemplate(path + ".disabled")
	if err != nil {
		return nil, err
	}
	template := ""
	if active != nil {
		template = *active
	} else if disabled != nil {
		template = *disabled
	}
	revision := "missing"
	if active != nil || disabled != nil {
		revision = fmt.Sprintf("%x", sha256.Sum256(j.Encode([]any{active != nil, template})))
	}
	return New("model", model, "template", template, "enabled", active != nil, "path", path, "revision", revision), nil
}
func SaveTemplate(model, template string, enabled bool, revision, root string) (*Object, error) {
	current, err := ReadTemplate(model, root)
	if err != nil {
		return nil, err
	}
	same := current.Get("template") == template && current.Get("enabled") == enabled && current.Get("revision") != "missing"
	if current.Get("revision") != revision && !same {
		return nil, fmt.Errorf("Template changed; reload before saving")
	}
	path := text(current.Get("path"))
	target, obsolete := path, path+".disabled"
	if !enabled {
		target, obsolete = obsolete, target
	}
	if !same {
		if _, err := storage.WriteFile(target, []byte(template), false); err != nil {
			return nil, err
		}
	}
	if err := storage.RemoveRegular(obsolete, storage.Remove, (*os.File).Sync); err != nil {
		return nil, err
	}
	return ReadTemplate(model, root)
}
func ActiveTemplates(root string) (*Object, error) {
	out := New()
	if root == "" {
		return out, nil
	}
	entries, err := storage.ReadDirectory(root)
	if os.IsNotExist(err) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".jinja") {
			continue
		}
		model, err := url.PathUnescape(strings.TrimSuffix(entry.Name(), ".jinja"))
		if err != nil {
			return nil, err
		}
		path, err := TemplateFile(model, root)
		if err != nil {
			return nil, err
		}
		value, err := readTemplate(path)
		if err != nil {
			return nil, err
		}
		if value != nil {
			out.Set(model, *value)
		}
	}
	return out, nil
}
func WithTemplates(request *Object, root string) (*Object, error) {
	if request.Has("chat_template") || request.Has("chat_template_overrides") {
		return request, nil
	}
	templates, err := ActiveTemplates(root)
	if err != nil {
		return nil, err
	}
	if len(templates.Keys()) == 0 {
		return request, nil
	}
	out := request.Copy()
	out.Set("chat_template_overrides", templates)
	return out, nil
}
