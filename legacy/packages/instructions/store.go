// Package instructions owns agent/skill records and their core/overlay selection.
// All filesystem operations belong to the shared storage package.
package instructions

import (
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type Store struct {
	CoreRoot, OverlayRoot string
	mu                    sync.Mutex
	cache                 map[string]fileCache
}

func New(core, overlay string) *Store {
	return &Store{CoreRoot: core, OverlayRoot: overlay, cache: map[string]fileCache{}}
}

func metadataString(meta map[string]any, key, path, fallback string) (string, error) {
	value, present := meta[key]
	if !present || value == nil {
		return fallback, nil
	}
	// An empty field is parsed as an empty list by the limited frontmatter
	// syntax. For string metadata it has the unambiguous meaning of empty text.
	if list, ok := value.([]string); ok && len(list) == 0 {
		return "", nil
	}
	text, ok := value.(string)
	if !ok {
		return "", fmt.Errorf("%s must be a string in %s", key, path)
	}
	return text, nil
}
func skillFromFile(path, source string) (map[string]any, error) {
	raw, found, err := readText(path)
	if err != nil || !found {
		return nil, err
	}
	id := filepath.Base(filepath.Dir(path))
	meta, body := ParseFrontmatter(raw)
	name, err := metadataString(meta, "name", path, id)
	if err != nil {
		return nil, err
	}
	description, err := metadataString(meta, "description", path, "")
	if err != nil {
		return nil, err
	}
	skill := map[string]any{"id": id, "name": name, "description": description, "content": body, "disabled": meta["disabled"] == true}
	if source != "" {
		skill["source"] = source
	}
	return skill, nil
}
func (s *Store) LoadSkill(id string) (map[string]any, error) {
	skill, err := skillFromFile(filepath.Join(s.OverlayRoot, "skills", id, "SKILL.md"), "overlay")
	if err != nil {
		return nil, err
	}
	if skill != nil {
		skill["id"] = id
		return skill, nil
	}
	return skillFromFile(filepath.Join(s.CoreRoot, "skills", id, "SKILL.md"), "")
}
func (s *Store) ListSkills(records bool, now int64) ([]map[string]any, error) {
	files, err := s.fileList("skills", "SKILL.md", !records, now)
	if err != nil {
		return nil, err
	}
	result := []map[string]any{}
	if !records {
		for _, file := range files {
			skill, err := skillFromFile(file.FullPath, file.Source)
			if err != nil {
				return nil, err
			}
			if skill != nil && skill["disabled"] != true {
				result = append(result, skill)
			}
		}
		return result, nil
	}
	ids := map[string]bool{}
	for _, file := range files {
		ids[strings.Split(file.RelPath, string(filepath.Separator))[0]] = true
	}
	ordered := []string{}
	for id := range ids {
		ordered = append(ordered, id)
	}
	sort.Slice(ordered, func(i, k int) bool { return j.CompareUTF16(ordered[i], ordered[k]) })
	for _, id := range ordered {
		core, err := skillFromFile(filepath.Join(s.CoreRoot, "skills", id, "SKILL.md"), "core")
		if err != nil {
			return nil, err
		}
		overlay, err := skillFromFile(filepath.Join(s.OverlayRoot, "skills", id, "SKILL.md"), "overlay")
		if err != nil {
			return nil, err
		}
		active := overlay
		if active == nil {
			active = core
		}
		if active == nil {
			continue
		}
		var snapshot map[string]any
		if core != nil {
			snapshot = skillInput(core)
		}
		active["id"], active["hasCore"], active["hasOverlay"] = id, core != nil, overlay != nil
		active["disabled"] = overlay != nil && overlay["disabled"] == true
		if core != nil {
			active["coreSnapshot"] = snapshot
		}
		result = append(result, active)
	}
	return result, nil
}
func skillInput(skill map[string]any) map[string]any {
	return map[string]any{"name": skill["name"], "description": skill["description"], "content": skill["content"], "disabled": skill["disabled"] == true}
}

func (s *Store) agent(path, id string) (map[string]any, string, error) {
	raw, found, err := readText(path)
	if err != nil || !found {
		return nil, "", err
	}
	meta, body := ParseFrontmatter(raw)
	name, err := metadataString(meta, "name", path, id)
	if err != nil {
		return nil, "", err
	}
	description, err := metadataString(meta, "description", path, "")
	if err != nil {
		return nil, "", err
	}
	skills, ok := meta["skills"].([]string)
	if !ok {
		skills = []string{}
	}
	agent := map[string]any{"id": id, "name": name, "description": description, "skills": skills}
	if temperature, ok := meta["temperature"].(float64); ok {
		if math.IsInf(temperature, 0) {
			// JSON cannot carry Infinity, but in-process callers previously could.
			agent["temperature"] = "Infinity"
			if temperature < 0 {
				agent["temperature"] = "-Infinity"
			}
		} else {
			agent["temperature"] = temperature
		}
	}
	return agent, body, nil
}
func (s *Store) ListAgents(now int64) ([]map[string]any, error) {
	files, err := s.fileList("agents", ".md", true, now)
	if err != nil {
		return nil, err
	}
	agents := []map[string]any{}
	for _, file := range files {
		id := strings.TrimSuffix(filepath.Base(file.FullPath), ".md")
		agent, _, err := s.agent(file.FullPath, id)
		if err != nil {
			return nil, err
		}
		if agent != nil {
			agents = append(agents, agent)
		}
	}
	return agents, nil
}
func (s *Store) ResolveAgent(id string, includeSkills bool) (map[string]any, error) {
	agent, body, err := s.agent(filepath.Join(s.OverlayRoot, "agents", id+".md"), id)
	if err != nil {
		return nil, err
	}
	if agent == nil {
		agent, body, err = s.agent(filepath.Join(s.CoreRoot, "agents", id+".md"), id)
	}
	if err != nil || agent == nil {
		return nil, err
	}
	if !includeSkills {
		agent["skills"] = []string{}
	}
	blocks := []map[string]any{}
	for _, name := range agent["skills"].([]string) {
		skill, err := s.LoadSkill(name)
		if err != nil {
			return nil, err
		}
		if skill != nil && skill["disabled"] != true {
			blocks = append(blocks, map[string]any{"name": skill["name"], "content": skill["content"]})
		}
	}
	agent["body"], agent["skillBlocks"] = body, blocks
	return agent, nil
}
func SanitizeID(value string) (string, error) {
	lower := cases.Lower(language.Und).String(trim(value))
	var id strings.Builder
	separator := false
	for _, r := range lower {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			id.WriteRune(r)
			separator = false
		} else if !separator {
			id.WriteByte('-')
			separator = true
		}
	}
	result := strings.Trim(id.String(), "-")
	if result == "" {
		return "", errors.New("Skill id is required")
	}
	return result, nil
}
func UniqueID(base string, existing []string) (string, error) {
	if base == "" {
		base = "skill"
	}
	root, err := SanitizeID(base)
	if err != nil {
		return "", err
	}
	used := map[string]bool{}
	for _, id := range existing {
		used[id] = true
	}
	if !used[root] {
		return root, nil
	}
	for i := 2; ; i++ {
		candidate := root + "-" + strconv.Itoa(i)
		if !used[candidate] {
			return candidate, nil
		}
	}
}
func normalizeInput(id string, input map[string]any) (map[string]any, error) {
	result := map[string]any{"disabled": input["disabled"] == true}
	for _, field := range []string{"name", "description", "content"} {
		text, ok := input[field].(string)
		if !ok {
			return nil, fmt.Errorf("Skill %s must be a string", field)
		}
		switch field {
		case "name":
			text = trim(text)
			if text == "" {
				text = id
			}
		case "description":
			text = strings.Join(strings.FieldsFunc(text, whitespace), " ")
		case "content":
			text = trim(strings.ReplaceAll(text, "\r\n", "\n"))
		}
		result[field] = text
	}
	if result["content"] == "" && result["disabled"] != true {
		return nil, errors.New("Skill content is required")
	}
	return result, nil
}
func formatSkill(input map[string]any) string {
	value := func(key string) string {
		text := trim(strings.ReplaceAll(input[key].(string), "\n", " "))
		if text == "" || text == "true" || text == "false" || numericLiteral.MatchString(text) ||
			len(text) >= 2 && (text[0] == '"' && text[len(text)-1] == '"' || text[0] == '\'' && text[len(text)-1] == '\'') {
			return "\"" + text + "\""
		}
		return text
	}
	lines := []string{"---", "name: " + value("name"), "description: " + value("description")}
	if input["disabled"] == true {
		lines = append(lines, "disabled: true")
	}
	lines = append(lines, "---", "", trim(input["content"].(string)), "")
	return strings.Join(lines, "\n")
}
func (s *Store) SaveSkill(id string, input map[string]any) (map[string]any, bool, error) {
	id, err := SanitizeID(id)
	if err != nil {
		return nil, false, err
	}
	input, err = normalizeInput(id, input)
	if err != nil {
		return nil, false, err
	}
	path := filepath.Join(s.OverlayRoot, "skills", id, "SKILL.md")
	if err := storage.MkdirAll(filepath.Dir(path), 0777); err != nil {
		return nil, false, err
	}
	text := formatSkill(input)
	current, found, err := readText(path)
	if err != nil {
		return nil, false, err
	}
	published := false
	if found && current == text {
		published, err = true, storage.ConfirmFileWrite(path)
	} else {
		published, err = storage.WriteContents(path, []byte(text), 0666)
	}
	if err != nil {
		return nil, published, err
	}
	clear(s.cache)
	saved, err := skillFromFile(path, "overlay")
	if err != nil {
		return nil, true, err
	}
	if saved == nil {
		return nil, true, fmt.Errorf("Failed to save skill %s", id)
	}
	core, err := skillFromFile(filepath.Join(s.CoreRoot, "skills", id, "SKILL.md"), "")
	if err != nil {
		return nil, true, err
	}
	saved["id"], saved["hasOverlay"], saved["hasCore"] = id, true, core != nil
	return saved, true, nil
}
func (s *Store) DeleteSkill(id string, reset bool) (map[string]any, bool, error) {
	id, err := SanitizeID(id)
	if err != nil {
		return nil, false, err
	}
	if !reset {
		core, err := skillFromFile(filepath.Join(s.CoreRoot, "skills", id, "SKILL.md"), "core")
		if err != nil {
			return nil, false, err
		}
		if core != nil {
			input := skillInput(core)
			input["disabled"] = true
			_, published, err := s.SaveSkill(id, input)
			return map[string]any{"ok": true, "mode": "disabled"}, published, err
		}
	}
	if err := storage.RemoveTree(filepath.Join(s.OverlayRoot, "skills", id)); err != nil {
		return nil, false, err
	}
	clear(s.cache)
	result := map[string]any{"ok": true}
	if !reset {
		result["mode"] = "removed"
	}
	return result, true, nil
}
