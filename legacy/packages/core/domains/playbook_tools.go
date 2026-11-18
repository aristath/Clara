package domains

import j "github.com/aristath/go-storage/jsonvalue"

// Editable playbooks retain the registry's historical MCP aliases. Model calls
// continue to use their canonical exposed names.
func (e *chatExposure) playbookToolName(name string) (string, error) {
	if _, err := e.policy("authorize", j.New("name", name)); err != nil {
		return "", err
	}
	registered, err := e.registry("registered", j.New("name", name))
	if err != nil || registered == true {
		return name, err
	}
	selected, err := e.registry("mcp-resolve", j.New("name", name, "handles", e.handles))
	if err != nil {
		return "", err
	}
	return stringValue(objectValue(selected).Get("name")), nil
}
