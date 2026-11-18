package workspacefiles

import (
	"errors"
	"path/filepath"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

const expansionSpace = `[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]`

var (
	playbookID         = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$`)
	cwdExpression      = regexp.MustCompile(`\bPlaybook_CWD\(` + expansionSpace + `*(?:"([^'"]+)"|'([^'"]+)')?` + expansionSpace + `*\)`)
	cwdCall            = regexp.MustCompile(`\bPlaybook_CWD` + expansionSpace + `*\(`)
	cwdPlaceholder     = regexp.MustCompile(`\bPLAYBOOK_CWD\b`)
	cwdPlaceholderCall = regexp.MustCompile(`\bPLAYBOOK_CWD` + expansionSpace + `*\(`)
	idPlaceholder      = regexp.MustCompile(`\{\{` + expansionSpace + `*playbook-id` + expansionSpace + `*\}\}`)
)

type cwdNeeded struct{ id string }

func (e cwdNeeded) Error() string { return "Playbook working directory needs its execution host" }

type expansion struct {
	root, home, workspace, playbooks string
	context                          *j.Object
	resolver                         bool
	resolved                         []any
	used                             int
}

func expansionID(value string) (string, error) {
	id := j.Trim(value)
	if !playbookID.MatchString(id) {
		return "", errors.New("Playbook_CWD playbook id must use lowercase letters, numbers, dots, underscores, or dashes")
	}
	return id, nil
}

func (p *expansion) defaultCwd(value string) (string, error) {
	id, err := expansionID(value)
	if err != nil {
		return "", err
	}
	return filepath.Join(p.playbooks, "artifacts", id), nil
}

func (p *expansion) cwd(value string) (string, error) {
	id, err := expansionID(value)
	if err != nil {
		return "", err
	}
	if id == p.context.Get("playbookId") {
		if cwd, ok := p.context.Get("playbookCwd").(string); ok && cwd != "" {
			return cwd, nil
		}
	}
	if p.resolver {
		index := p.used
		p.used++
		if index >= len(p.resolved) {
			return "", cwdNeeded{id}
		}
		return j.String(p.resolved[index]), nil
	}
	return p.defaultCwd(id)
}

func (p *expansion) currentID() (string, error) {
	id, _ := p.context.Get("playbookId").(string)
	if id == "" {
		return "", errors.New(`PLAYBOOK_CWD and Playbook_CWD() require a playbook execution context; use Playbook_CWD("playbook-id") for a named playbook cwd`)
	}
	return id, nil
}

func shellCwd(value string, offset int) bool {
	return offset > 0 && value[offset-1] == '$' || offset > 1 && value[offset-1] == '{' && value[offset-2] == '$'
}

func (p *expansion) playbook(value string) (string, error) {
	var err error
	expanded := cwdExpression.ReplaceAllStringFunc(value, func(match string) string {
		if err != nil {
			return match
		}
		parts := cwdExpression.FindStringSubmatch(match)
		id := parts[1]
		if id == "" {
			id = parts[2]
		}
		if id == "" {
			id, err = p.currentID()
		}
		if err != nil {
			return match
		}
		var cwd string
		cwd, err = p.cwd(id)
		return cwd
	})
	if err != nil {
		return "", err
	}
	var result strings.Builder
	last := 0
	for _, span := range cwdPlaceholder.FindAllStringIndex(expanded, -1) {
		result.WriteString(expanded[last:span[0]])
		if shellCwd(expanded, span[0]) || span[1] < len(expanded) && expanded[span[1]] == '(' {
			result.WriteString(expanded[span[0]:span[1]])
		} else {
			id, err := p.currentID()
			if err != nil {
				return "", err
			}
			cwd, err := p.cwd(id)
			if err != nil {
				return "", err
			}
			result.WriteString(cwd)
		}
		last = span[1]
	}
	result.WriteString(expanded[last:])
	expanded = result.String()
	if cwdCall.MatchString(expanded) || cwdPlaceholderCall.MatchString(expanded) {
		return "", errors.New(`Malformed playbook cwd shorthand. Use PLAYBOOK_CWD, Playbook_CWD(), or Playbook_CWD("playbook-id").`)
	}
	return expanded, nil
}

func (p *expansion) base(value string) string {
	return strings.ReplaceAll(strings.ReplaceAll(value, "@/", p.root+"/"), "~/", p.home+"/")
}

func (p *expansion) path(value string) (string, error) {
	value, err := p.playbook(value)
	if err != nil {
		return "", err
	}
	return p.base(value), nil
}

func (p *expansion) tree(value any, uses bool) (any, error) {
	switch value := value.(type) {
	case string:
		if !uses {
			return p.path(value)
		}
		if cwdCall.MatchString(value) {
			return true, nil
		}
		for _, span := range cwdPlaceholder.FindAllStringIndex(value, -1) {
			if !shellCwd(value, span[0]) {
				return true, nil
			}
		}
		return false, nil
	case []any:
		result := make([]any, len(value))
		for i, entry := range value {
			out, err := p.tree(entry, uses)
			if err != nil {
				return nil, err
			}
			if uses && out == true {
				return true, nil
			}
			result[i] = out
		}
		if !uses {
			return result, nil
		}
	case *j.Object:
		result := j.New()
		for _, key := range value.Keys() {
			out, err := p.tree(value.Get(key), uses)
			if err != nil {
				return nil, err
			}
			if uses && out == true {
				return true, nil
			}
			result.Set(key, out)
		}
		if !uses {
			return result, nil
		}
	default:
		if !uses {
			return value, nil
		}
	}
	return false, nil
}

// Expand is pure application path preparation. A resolver reply asks the
// existing execution host for one cwd value, never a serialized function.
func Expand(q *j.Object) *j.Object {
	text := func(key string) string { value, _ := q.Get(key).(string); return value }
	context, _ := q.Get("context").(*j.Object)
	resolved, _ := q.Get("resolved").([]any)
	p := &expansion{root: text("root"), home: text("home"), workspace: text("workspace"), playbooks: text("playbooks"), context: context, resolver: q.Get("resolver") == true, resolved: resolved}
	value := q.Get("value")
	var result any
	var err error
	switch text("op") {
	case "defaultWorkspace":
		result = p.workspace
	case "defaultPlaybookCwd":
		result, err = p.defaultCwd(j.String(value))
	case "expandBasePath":
		result = p.base(j.String(value))
	case "expandPath":
		result, err = p.path(j.String(value))
	case "expandPlaybookCwdPath":
		result, err = p.playbook(j.String(value))
	case "expandPaths":
		result, err = p.tree(value, false)
	case "valueUsesPlaybookCwd":
		result, err = p.tree(value, true)
	case "resolvePlaybookCwd":
		var id, cwd string
		id, err = expansionID(j.String(value))
		if err == nil {
			cwd, err = p.defaultCwd(id)
		}
		if err == nil {
			p.context = j.New("playbookId", id, "playbookCwd", cwd)
			p.resolver = false
			raw := j.Trim(text("cwd"))
			if raw == "" {
				raw = "@/playbooks/artifacts/{{playbook-id}}"
			}
			result, err = p.path(idPlaceholder.ReplaceAllString(raw, id))
		}
	case "expandSettings":
		settings, ok := value.(*j.Object)
		if !ok {
			err = errors.New("Settings must be an object")
			break
		}
		workspace, _ := settings.Get("workspace").(string)
		if workspace == "" {
			workspace = p.workspace
		}
		p.context = nil
		p.resolver = false
		workspace, err = p.path(workspace)
		if err == nil {
			result, err = p.tree(settings, false)
		}
		if err == nil {
			result.(*j.Object).Set("workspace", workspace)
		}
	default:
		err = errors.New("Unknown path expansion operation")
	}
	if err != nil {
		var needed cwdNeeded
		if errors.As(err, &needed) {
			return j.New("cwd", needed.id)
		}
		return j.New("error", err.Error())
	}
	return j.New("result", result)
}
