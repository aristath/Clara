package chatcontext

import (
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path/filepath"
	"regexp"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

//go:embed context-templates.json
var contextTemplateConfig []byte

var templateRegistry = func() *Object {
	value, err := j.Decode(contextTemplateConfig)
	if err != nil {
		panic(err)
	}
	return object(value)
}()
var templateTokens = regexp.MustCompile(`\{\{([\s\S]*?)\}\}`)
var templateName = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)

type templateToken struct {
	start, end int
	marker     byte
	name       string
}

// ContextTemplate is a single validated snapshot, reused when re-budgeting.
// Substitutions are data; they never introduce new template instructions.
type ContextTemplate struct {
	Text   string
	Source *Object
	tokens []templateToken
}

func CompileContextTemplate(content string, source *Object) (*ContextTemplate, error) {
	known := map[string]bool{}
	for _, name := range array(templateRegistry.Get("placeholders")) {
		known[text(name)] = true
	}
	result := &ContextTemplate{Text: content, Source: source}
	stack, boundary := []string{}, -1
	invalid := func(message string, at int) error {
		return fmt.Errorf("Invalid context template %s:%d: %s", text(source.Get("path")), strings.Count(content[:at], "\n")+1, message)
	}
	for _, at := range templateTokens.FindAllStringSubmatchIndex(content, -1) {
		raw := content[at[2]:at[3]]
		token := templateToken{start: at[0], end: at[1], name: raw}
		if raw != "" && strings.ContainsRune("!#^/", rune(raw[0])) {
			token.marker, token.name = raw[0], raw[1:]
		}
		if !templateName.MatchString(token.name) {
			return nil, invalid("Invalid placeholder "+content[token.start:token.end], token.start)
		}
		result.tokens = append(result.tokens, token)
		if token.marker == '!' {
			continue
		}
		if !known[token.name] {
			return nil, invalid("Unknown placeholder "+content[token.start:token.end]+"; read docs/context.md", token.start)
		}
		switch {
		case token.name == "CHAT_MESSAGES":
			if token.marker != 0 || len(stack) != 0 || boundary >= 0 {
				return nil, invalid("CHAT_MESSAGES must appear exactly once, outside sections", token.start)
			}
			boundary = token.start
			if trim(content[token.end:]) != "" {
				return nil, invalid("CHAT_MESSAGES must be the last content in the file", token.start)
			}
		case token.marker == '#' || token.marker == '^':
			stack = append(stack, token.name)
		case token.marker == '/':
			if len(stack) == 0 || stack[len(stack)-1] != token.name {
				return nil, invalid("Unmatched section "+content[token.start:token.end], token.start)
			}
			stack = stack[:len(stack)-1]
		}
	}
	if len(stack) > 0 {
		return nil, invalid("Unclosed section "+stack[len(stack)-1], len(content))
	}
	if boundary < 0 {
		return nil, invalid("Missing final {{CHAT_MESSAGES}} boundary", len(content))
	}
	remainder := templateTokens.ReplaceAllString(content, "")
	if strings.Contains(remainder, "{{") || strings.Contains(remainder, "}}") {
		return nil, invalid("Unclosed placeholder delimiters", 0)
	}
	return result, nil
}

// UsesPrefix reports referenced data and section names, excluding comments.
func (t *ContextTemplate) UsesPrefix(prefix string) bool {
	for _, token := range t.tokens {
		if token.marker != '!' && strings.HasPrefix(token.name, prefix) {
			return true
		}
	}
	return false
}

func (t *ContextTemplate) Render(values *Object, part string) string {
	if part == "" {
		part = "header"
	}
	enabled, sections, parts := []bool{true}, []bool{}, []string{"header"}
	include := func() bool { return enabled[len(enabled)-1] && parts[len(parts)-1] == part }
	var output strings.Builder
	cursor := 0
	for _, token := range t.tokens {
		if include() {
			output.WriteString(t.Text[cursor:token.start])
		}
		cursor = token.end
		value := values.Get(token.name)
		switch token.marker {
		case '#', '^':
			section := ""
			if token.marker == '#' {
				switch token.name {
				case "NEW_THOUGHT":
					section = "newThought"
				case "RUNTIME_CONTEXT":
					section = "runtime"
					for _, parent := range parts {
						if parent == "conversationNote" {
							section = ""
						}
					}
				case "WORKING_MEMORY_AVAILABLE":
					section = "conversationNote"
				case "OMITTED_MESSAGES":
					section = "runtime"
				}
			}
			sections = append(sections, section != "")
			if section != "" {
				parts = append(parts, section)
			}
			present := truth(value)
			if token.marker == '^' {
				present = !present
			}
			enabled = append(enabled, enabled[len(enabled)-1] && present)
		case '/':
			if sections[len(sections)-1] {
				parts = parts[:len(parts)-1]
			}
			sections = sections[:len(sections)-1]
			enabled = enabled[:len(enabled)-1]
		default:
			if include() && token.marker == '!' {
				output.WriteString("{{" + token.name + "}}")
			} else if include() && token.name != "CHAT_MESSAGES" && value != nil {
				output.WriteString(j.String(value))
			}
		}
	}
	return trim(output.String())
}

func LoadContextTemplate(dataRoot, appRoot, mode string) (*ContextTemplate, error) {
	if mode == "" {
		mode = "chat"
	}
	filename := text(object(templateRegistry.Get("files")).Get(mode))
	if filename == "" {
		return nil, fmt.Errorf("Unknown context mode %s", mode)
	}
	read := func(path string) ([]byte, error) {
		file, _, err := storage.OpenReadFile(path)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		return io.ReadAll(file)
	}
	path, kind := filepath.Join(dataRoot, filename), "override"
	content, err := read(path)
	if errors.Is(err, fs.ErrNotExist) {
		path, kind = filepath.Join(appRoot, "data", filename), "default"
		content, err = read(path)
		if err != nil {
			return nil, fmt.Errorf("Cannot read default context template %s: %w", path, err)
		}
	} else if err != nil {
		return nil, fmt.Errorf("Cannot read context template %s: %w", path, err)
	}
	decoded, _ := unicode.UTF8.NewDecoder().Bytes(content)
	return CompileContextTemplate(string(decoded), New("kind", kind, "path", path, "sha256", fmt.Sprintf("%x", sha256.Sum256(decoded))))
}
