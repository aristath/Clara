package domains

import (
	"fmt"
	"path/filepath"

	j "github.com/aristath/go-storage/jsonvalue"
)

func arrayValue(value any) []any { values, _ := value.([]any); return values }

func (h *Handler) playbookJSON(folder, name string) (any, error) {
	file, err := h.definitions.ReadDefinitionFile(filepath.Join(h.appRoot, "data/playbooks"), filepath.Join(h.root, "playbooks"), folder, name)
	if err != nil {
		return nil, err
	}
	return j.Decode([]byte(stringValue(file.Get("content"))))
}

func (h *Handler) playbookToolDefinition(folder, name string) (*j.Object, error) {
	value, err := h.playbookJSON(folder, "tools.json")
	if err != nil {
		return nil, err
	}
	definition := objectValue(objectValue(value).Get(name))
	if definition.Get("type") != "function" || objectValue(definition.Get("function")).Get("name") != name {
		return nil, fmt.Errorf("Playbook %s has no %s tool definition", folder, name)
	}
	return definition, nil
}
