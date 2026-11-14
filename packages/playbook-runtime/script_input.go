package playbooks

import (
	"errors"
	"path/filepath"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Script preparation shares the callback's captured environment. Explicit call
// overrides follow the Clara values, as in the existing editable playbook API.
func scriptInput(value any, options, facts *Object) (*Object, error) {
	file, ok := value.(string)
	if !ok {
		return nil, errors.New("Script file must be a string")
	}
	path := file
	if !strings.HasPrefix(file, "/") {
		path = filepath.Join(text(facts.Get("playbookDir")), file)
	}
	interpreter := ""
	switch strings.ToLower(filepath.Ext(file)) {
	case ".py":
		interpreter = "python"
	case ".sh":
		interpreter = "sh"
	}
	cwd := text(facts.Get("workDir"))
	if truthy(options.Get("cwd")) {
		cwd, ok = options.Get("cwd").(string)
		if !ok {
			return nil, errors.New("Script working directory must be a string")
		}
		if !strings.HasPrefix(cwd, "/") {
			cwd = filepath.Join(text(facts.Get("playbookDir")), cwd)
		}
	}
	env := j.New().Merge(object(facts.Get("env"))).Merge(j.New("CLARA_USER_ID", facts.Get("userId"),
		"CLARA_DATA_DIR", facts.Get("claraDir"), "CLARA_APP_ROOT", facts.Get("appRoot"))).Merge(object(options.Get("env")))
	prepared := j.New("cwd", cwd, "env", env)
	if interpreter == "" {
		prepared.Set("path", path)
	} else {
		prepared.Set("command", interpreter+" '"+strings.ReplaceAll(path, "'", "'\\''")+"'")
	}
	if options.Has("timeoutSeconds") {
		prepared.Set("timeout", options.Get("timeoutSeconds"))
	}
	return prepared, nil
}
